/**
 * Deleted-account reconcile.
 *
 * Account deletions normally arrive as `user.deleted` events. One that never
 * arrived (an outage longer than the event bus retries, a deletion before
 * Synapse subscribed) would leave the account's data here indefinitely, so
 * this periodically asks the IDP which of Synapse's active accounts still
 * exist and runs the same deletion for the ones it positively reports as
 * missing. It never acts on an error, a timeout, or an answer it cannot fully
 * account for: those batches are skipped and retried on the next run.
 *
 * It also re-runs the deletion for already-tombstoned accounts that still hold
 * data the deletion removes (a request in flight during the erase can insert
 * a provider key or a key after it), so nothing outlives a deletion for longer
 * than one reconcile interval
 */

import { and, asc, gt, isNotNull, isNull, sql } from "drizzle-orm";

import { dbPool } from "lib/db";
import {
  apiKeyTable,
  providerKeyTable,
  userPreferenceTable,
  userTable,
} from "lib/db/schema";
import { handleUserDeleted } from "lib/idp/webhooks";
import describeError from "lib/logging/describeError";
import knownError from "lib/logging/knownError";

/** Answer from the IDP: every asked id is in exactly one list */
export type ExistenceAnswer = { found: string[]; missing: string[] };

/** Batch account-existence lookup */
export type ExistenceLookup = (ids: string[]) => Promise<ExistenceAnswer>;

/** Ids per IDP request (the IDP accepts at most 200) */
const BATCH_SIZE = 100;

/**
 * Guard for automatic passes: the whole scan finishes before anything is
 * erased, and the pass erases nothing when more than this many accounts, or
 * (when more than one) more than MAX_MISSING_SHARE of the accounts checked,
 * come back missing. Such a count points at the IDP answering from the wrong
 * source (a restore, a wrong database, changed subject ids) more likely than
 * at real deletions, and a false erase locks a real person out for good, so a
 * human runs the reconcile script after checking instead
 */
const MAX_ERASURES_PER_RUN = 10;
const MAX_MISSING_SHARE = 0.1;

/** Whether an automatic pass may erase `missing` of `checked` accounts */
export const withinErasureGuard = (
  missing: number,
  checked: number,
  maxErasures: number = MAX_ERASURES_PER_RUN,
): boolean => {
  if (missing > maxErasures) return false;
  if (missing > 1 && missing > checked * MAX_MISSING_SHARE) return false;
  return true;
};

/** Per-request timeout for the IDP lookup */
const LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Lookup against the IDP's `POST /api/users/existence`, authenticated with
 * the service key. Throws on any non-200 or malformed answer, so a failure is
 * never mistaken for "missing". Ids travel in the request body, never the URL
 */
export const createIdpExistenceLookup = ({
  authBaseUrl,
  serviceKey,
  fetchImpl = fetch,
}: {
  authBaseUrl: string;
  serviceKey: string;
  fetchImpl?: typeof fetch;
}): ExistenceLookup => {
  const url = `${authBaseUrl.replace(/\/+$/, "")}/api/users/existence`;
  return async (ids) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ userIds: ids }),
      // Never follow a redirect: the service key must only reach the IDP
      redirect: "error",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      throw knownError(
        "LookupRefused",
        `existence lookup answered ${response.status}`,
        response.status,
      );
    }
    const body = (await response.json()) as Partial<ExistenceAnswer>;
    if (!Array.isArray(body.found) || !Array.isArray(body.missing)) {
      throw knownError(
        "UnexpectedAnswer",
        "existence lookup answered an unexpected shape",
      );
    }
    return { found: body.found, missing: body.missing };
  };
};

/**
 * Keep only ids the answer positively reports as missing, and only when the
 * answer accounts for every asked id exactly once. Anything else (an id in
 * both lists, an id in neither, an id nobody asked about) rejects the whole
 * batch
 */
export const positivelyMissing = (
  asked: string[],
  answer: ExistenceAnswer,
): string[] | null => {
  const askedSet = new Set(asked.map((id) => id.toLowerCase()));
  const found = new Set(answer.found.map((id) => String(id).toLowerCase()));
  const missing = new Set(answer.missing.map((id) => String(id).toLowerCase()));

  for (const id of [...found, ...missing]) {
    if (!askedSet.has(id)) return null;
  }
  for (const id of askedSet) {
    if (found.has(id) === missing.has(id)) return null;
  }
  return asked.filter((id) => missing.has(id.toLowerCase()));
};

export type ReconcileResult = {
  checked: number;
  missing: string[];
  /** Tombstoned accounts that still held data the deletion removes */
  leftovers: string[];
  erased: number;
  failedBatches: number;
  failedErasures: number;
  /** The erasure guard refused to erase the missing accounts */
  guardTripped: boolean;
};

/**
 * Find active Synapse accounts the IDP reports as deleted and (when `apply`)
 * run the account-deletion handler for each. A dry run only reports
 */
export const reconcileDeletedUsers = async ({
  lookup,
  apply,
  db = dbPool,
  erase = (userId: string) =>
    handleUserDeleted({ eventType: "user.deleted", userId }),
  batchSize = BATCH_SIZE,
  guard = (missing, answered) => withinErasureGuard(missing, answered),
}: {
  lookup: ExistenceLookup;
  apply: boolean;
  db?: typeof dbPool;
  erase?: (identityProviderId: string) => Promise<void>;
  batchSize?: number;
  /**
   * Decides from the full scan whether the missing accounts may be erased.
   * The hand-run script passes a guard that always allows
   */
  guard?: (missing: number, answered: number, missingIds: string[]) => boolean;
}): Promise<ReconcileResult> => {
  const result: ReconcileResult = {
    checked: 0,
    missing: [],
    leftovers: [],
    erased: 0,
    failedBatches: 0,
    failedErasures: 0,
    guardTripped: false,
  };

  let after: string | null = null;
  // Ids the IDP actually answered for (the guard's share is measured on these)
  let answered = 0;
  for (;;) {
    const page = await db
      .select({ identityProviderId: userTable.identityProviderId })
      .from(userTable)
      .where(
        after
          ? and(
              isNull(userTable.deletedAt),
              gt(userTable.identityProviderId, after),
            )
          : isNull(userTable.deletedAt),
      )
      .orderBy(asc(userTable.identityProviderId))
      .limit(batchSize);
    if (page.length === 0) break;

    const ids = page.map((row) => row.identityProviderId);
    after = ids[ids.length - 1] ?? null;
    result.checked += ids.length;

    let missing: string[] | null;
    try {
      missing = positivelyMissing(ids, await lookup(ids));
    } catch (err) {
      missing = null;
      console.error(
        "[reconcile] existence lookup failed, batch skipped:",
        describeError(err),
      );
    }
    if (missing === null) {
      result.failedBatches += 1;
      continue;
    }

    answered += ids.length;
    result.missing.push(...missing);
  }

  // Decide from the complete scan, before erasing anything
  if (apply && result.missing.length > 0) {
    if (!guard(result.missing.length, answered, result.missing)) {
      result.guardTripped = true;
      console.error(
        `[reconcile] ${result.missing.length} of ${answered} answered accounts reported missing, refused by the erasure guard; nothing erased, run the reconcile script after checking`,
      );
    } else {
      for (const id of result.missing) {
        try {
          await erase(id);
          result.erased += 1;
        } catch (err) {
          result.failedErasures += 1;
          console.error(
            "[reconcile] account erase failed, retried next run:",
            describeError(err),
          );
        }
      }
    }
  }

  // Tombstones that still hold personal data, provider keys, preferences,
  // usable keys, or keys billed to the person (inserted by a request in
  // flight during the erase): run the same deletion again
  const leftovers = await db
    .select({ identityProviderId: userTable.identityProviderId })
    .from(userTable)
    .where(
      and(
        isNotNull(userTable.deletedAt),
        sql`(
          ${userTable.email} is not null
          or ${userTable.name} is not null
          or ${userTable.avatarUrl} is not null
          or exists (select 1 from ${providerKeyTable} where ${providerKeyTable.userId} = ${userTable.id})
          or exists (select 1 from ${userPreferenceTable} where ${userPreferenceTable.userId} = ${userTable.id})
          or exists (
            select 1 from ${apiKeyTable}
            where ${apiKeyTable.userId} = ${userTable.id}
              and (
                ${apiKeyTable.revokedAt} is null
                or (
                  ${apiKeyTable.organizationId} is null
                  and ${apiKeyTable.workspaceId} is null
                  and coalesce(${apiKeyTable.billingEntityType}, '') <> 'organization'
                )
              )
          )
        )`,
      ),
    );
  result.leftovers = leftovers.map((row) => row.identityProviderId);
  if (apply) {
    for (const id of result.leftovers) {
      try {
        await erase(id);
        result.erased += 1;
      } catch (err) {
        result.failedErasures += 1;
        console.error(
          "[reconcile] leftover erase failed, retried next run:",
          describeError(err),
        );
      }
    }
  }

  console.info(
    JSON.stringify({
      type: "deleted_account_reconcile",
      apply,
      checked: result.checked,
      missing: result.missing.length,
      leftovers: result.leftovers.length,
      erased: result.erased,
      failedBatches: result.failedBatches,
      failedErasures: result.failedErasures,
      guardTripped: result.guardTripped,
      timestamp: new Date().toISOString(),
    }),
  );

  return result;
};
