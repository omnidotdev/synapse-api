/**
 * IDP webhook handler for account, organization, and membership lifecycle
 * events.
 *
 * `user.deleted` erases the person's data (keeping, as revoked and
 * pseudonymous tombstones, only what a surviving workspace bills), and
 * `organization.deleted` erases everything keyed to the organization. Both
 * first revoke the affected API keys in their own committed step (and evict
 * them from the gateway cache), so a key stops working even if the erase
 * that follows fails. The erase runs in one transaction; on failure the
 * webhook returns 500 and the event bus retries, and every step is
 * idempotent, so a redelivery of an already-processed event is a no-op.
 *
 * `member.removed`, and a `member.role_changed` that drops a member below
 * admin, revoke the workspace keys that member created there, since creating
 * one needs a workspace admin. Only keys created before the event are
 * revoked, so a stale or replayed event never revokes a key made after the
 * member came back or was promoted again.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { AUTH_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db";
import {
  apiKeyTable,
  providerKeyTable,
  usageEventTable,
  userPreferenceTable,
  userTable,
  workspaceTable,
} from "lib/db/schema";
import { invalidateGatewayKeys } from "lib/gateway/invalidateKeys";
import describeError from "lib/logging/describeError";

interface OrganizationDeletedPayload {
  eventType: "organization.deleted";
  organizationId: string;
  deletedAt: string;
}

interface UserDeletedPayload {
  eventType: "user.deleted";
  /** IDP user id (Synapse `user.identity_provider_id`) */
  userId: string;
}

type MemberRole = "owner" | "admin" | "member";

interface MemberRemovedPayload {
  eventType: "member.removed";
  organizationId: string;
  /** IDP user id (Synapse `user.identity_provider_id`) */
  userId: string;
  /** When the membership ended (the CloudEvent `time`) */
  timestamp: string;
}

interface MemberRoleChangedPayload {
  eventType: "member.role_changed";
  organizationId: string;
  /** IDP user id (Synapse `user.identity_provider_id`) */
  userId: string;
  oldRole?: MemberRole;
  newRole?: MemberRole;
  /** When the role changed (the CloudEvent `time`) */
  timestamp: string;
}

type IDPWebhookPayload =
  | OrganizationDeletedPayload
  | UserDeletedPayload
  | MemberRemovedPayload
  | MemberRoleChangedPayload;

/** Roles that may hold a workspace's direct keys (creating one needs admin) */
const KEY_HOLDER_ROLES: readonly string[] = ["owner", "admin"];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Verify HMAC-SHA256 signature from the IDP.
 */
const verifySignature = (
  payload: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expectedSignature = createHmac("sha256", secret)
      .update(payload)
      .digest("hex");

    const signatureBuffer = Buffer.from(signature, "hex");
    const expectedBuffer = Buffer.from(expectedSignature, "hex");

    if (signatureBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(signatureBuffer, expectedBuffer);
  } catch {
    return false;
  }
};

/** Gateway evictions run after commit and never fail the webhook */
const evictKeys = (keyHashes: string[]): void => {
  const unique = [...new Set(keyHashes)];
  if (unique.length > 0) void invalidateGatewayKeys(unique);
};

/**
 * Handle organization deletion.
 *
 * The organization's keys are its direct keys (`organization_id`), keys
 * scoped to its workspaces, and product-provisioned keys that bill it
 * (`billing_entity_type = organization`). They are revoked right away in their
 * own committed step, so they stop authenticating even if the erase fails,
 * then erased with their usage events and the workspaces in one transaction.
 * The organization no longer exists, so no surviving allowance counts that
 * usage. Every deleted key is evicted from the gateway after commit, so a
 * retry after a crash still evicts what an earlier attempt revoked
 */
export const handleOrganizationDeleted = async (
  payload: OrganizationDeletedPayload,
): Promise<void> => {
  const { organizationId, deletedAt } = payload;

  const workspaces = await dbPool
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(eq(workspaceTable.organizationId, organizationId));
  const workspaceIds = workspaces.map((w) => w.id);

  const ownedByOrganization = or(
    eq(apiKeyTable.organizationId, organizationId),
    and(
      eq(apiKeyTable.billingEntityType, "organization"),
      eq(apiKeyTable.billingEntityId, organizationId),
    ),
    ...(workspaceIds.length > 0
      ? [inArray(apiKeyTable.workspaceId, workspaceIds)]
      : []),
  );

  // Step 1, committed on its own: the keys stop working now
  const revokedKeys = await dbPool
    .update(apiKeyTable)
    .set({ revokedAt: new Date().toISOString() })
    .where(and(ownedByOrganization, isNull(apiKeyTable.revokedAt)))
    .returning({ keyHash: apiKeyTable.keyHash });
  evictKeys(revokedKeys.map((k) => k.keyHash));

  // Step 2: erase, all or nothing
  const erased = await dbPool.transaction(async (tx) => {
    const keys = await tx
      .select({ id: apiKeyTable.id, keyHash: apiKeyTable.keyHash })
      .from(apiKeyTable)
      .where(ownedByOrganization);
    const keyIds = keys.map((k) => k.id);

    const usageScope = [
      ...(keyIds.length > 0 ? [inArray(usageEventTable.apiKeyId, keyIds)] : []),
      ...(workspaceIds.length > 0
        ? [inArray(usageEventTable.workspaceId, workspaceIds)]
        : []),
    ];
    const usageEvents =
      usageScope.length > 0
        ? await tx
            .delete(usageEventTable)
            .where(or(...usageScope))
            .returning({ id: usageEventTable.id })
        : [];

    const apiKeys =
      keyIds.length > 0
        ? await tx
            .delete(apiKeyTable)
            .where(inArray(apiKeyTable.id, keyIds))
            .returning({ id: apiKeyTable.id })
        : [];

    const removedWorkspaces = await tx
      .delete(workspaceTable)
      .where(eq(workspaceTable.organizationId, organizationId))
      .returning({ id: workspaceTable.id });

    return {
      keyHashes: keys.map((k) => k.keyHash),
      usageEvents: usageEvents.length,
      apiKeys: apiKeys.length,
      workspaces: removedWorkspaces.length,
    };
  });
  // Keys this attempt did not just revoke (revoked by an earlier attempt that
  // crashed before evicting, or created since) are evicted now
  const justRevoked = new Set(revokedKeys.map((k) => k.keyHash));
  evictKeys(erased.keyHashes.filter((h) => !justRevoked.has(h)));

  console.info(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "organization.deleted",
      organizationId,
      deletedAt,
      apiKeysRevoked: revokedKeys.length,
      apiKeysDeleted: erased.apiKeys,
      usageEventsDeleted: erased.usageEvents,
      workspacesRemoved: erased.workspaces,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Whether a key bills a workspace (an organization) rather than the person:
 * a direct key owned by a workspace or scoped to a workspace resource, or a
 * product key billed to an organization
 */
const billsWorkspace = (key: {
  organizationId: string | null;
  workspaceId: string | null;
  billingEntityType: string | null;
}): boolean =>
  key.organizationId !== null ||
  key.workspaceId !== null ||
  key.billingEntityType === "organization";

/**
 * Handle account deletion.
 *
 * First, in its own committed step, marks the account deleted (`deleted_at`),
 * clears its email, name, and avatar, and revokes all of its API keys: from
 * then on any token for the account is refused and its keys stop working,
 * even if the erase below fails and is retried. Then, in one transaction:
 * - provider keys (third-party secrets) and preferences are hard deleted
 * - keys billed to the person (legacy direct keys, product keys billed to the
 *   user) are hard deleted with their usage events
 * - keys billed to a workspace stay as revoked tombstones with their usage,
 *   because that usage is the surviving workspace's: it counts toward the
 *   workspace's monthly allowance and feeds billing reconciliation, so
 *   erasing it would hand back quota and break the ledger
 * - the user row is kept as that tombstone (opaque IDP id, plan, deleted_at,
 *   no personal data): it holds the usage foreign keys and is what makes a
 *   still-valid token for the account get refused instead of re-creating it
 * Every key of the person is evicted from the gateway, so a retry after a
 * crash still evicts what an earlier attempt revoked
 */
export const handleUserDeleted = async (
  payload: UserDeletedPayload,
): Promise<void> => {
  const { userId: identityProviderId } = payload;

  // Step 1, committed on its own: the account is marked deleted (its tokens
  // are refused from here on), its personal data cleared, and its keys stop
  // working now. An upsert, so an account Synapse never saw also gets a
  // tombstone (nothing can create it later), and the unique index settles a
  // race with a first sign-in: either way the row ends up tombstoned
  const { user, wasKnown, revokedKeys } = await dbPool.transaction(
    async (tx) => {
      const now = new Date().toISOString();
      const [existing] = await tx
        .select({ id: userTable.id })
        .from(userTable)
        .where(eq(userTable.identityProviderId, identityProviderId))
        .limit(1);
      const [row] = await tx
        .insert(userTable)
        .values({ identityProviderId, deletedAt: now })
        .onConflictDoUpdate({
          target: userTable.identityProviderId,
          set: {
            deletedAt: sql`coalesce(${userTable.deletedAt}, ${now})`,
            email: null,
            name: null,
            avatarUrl: null,
            updatedAt: now,
          },
        })
        .returning({ id: userTable.id });
      if (!row) throw new Error("Tombstone upsert returned no row");
      const revoked = await tx
        .update(apiKeyTable)
        .set({ revokedAt: now })
        .where(
          and(eq(apiKeyTable.userId, row.id), isNull(apiKeyTable.revokedAt)),
        )
        .returning({ keyHash: apiKeyTable.keyHash });
      return { user: row, wasKnown: !!existing, revokedKeys: revoked };
    },
  );

  let revokedCount = 0;
  let erased = {
    usageEvents: 0,
    providerKeys: 0,
    preferences: 0,
    apiKeysDeleted: 0,
    apiKeysKept: 0,
  };

  revokedCount = revokedKeys.length;
  evictKeys(revokedKeys.map((k) => k.keyHash));

  // Step 2: erase, all or nothing
  const result = await dbPool.transaction(async (tx) => {
    const keys = await tx
      .select({
        id: apiKeyTable.id,
        keyHash: apiKeyTable.keyHash,
        organizationId: apiKeyTable.organizationId,
        workspaceId: apiKeyTable.workspaceId,
        billingEntityType: apiKeyTable.billingEntityType,
      })
      .from(apiKeyTable)
      .where(eq(apiKeyTable.userId, user.id));
    const personalKeyIds = keys
      .filter((k) => !billsWorkspace(k))
      .map((k) => k.id);

    const usageEvents =
      personalKeyIds.length > 0
        ? await tx
            .delete(usageEventTable)
            .where(inArray(usageEventTable.apiKeyId, personalKeyIds))
            .returning({ id: usageEventTable.id })
        : [];

    // Deleting provider and API keys cascades their api_key_provider links
    const providerKeys = await tx
      .delete(providerKeyTable)
      .where(eq(providerKeyTable.userId, user.id))
      .returning({ id: providerKeyTable.id });

    const preferences = await tx
      .delete(userPreferenceTable)
      .where(eq(userPreferenceTable.userId, user.id))
      .returning({ id: userPreferenceTable.id });

    const apiKeys =
      personalKeyIds.length > 0
        ? await tx
            .delete(apiKeyTable)
            .where(inArray(apiKeyTable.id, personalKeyIds))
            .returning({ id: apiKeyTable.id })
        : [];

    const keysKept = keys.length - apiKeys.length;

    return {
      keyHashes: keys.map((k) => k.keyHash),
      erased: {
        usageEvents: usageEvents.length,
        providerKeys: providerKeys.length,
        preferences: preferences.length,
        apiKeysDeleted: apiKeys.length,
        apiKeysKept: keysKept,
      },
    };
  });
  // Keys this attempt did not just revoke (revoked by an earlier attempt
  // that crashed before evicting, or created since) are evicted now
  const justRevoked = new Set(revokedKeys.map((k) => k.keyHash));
  evictKeys(result.keyHashes.filter((h) => !justRevoked.has(h)));
  erased = result.erased;

  // Receipt line: only opaque ids and counts, never personal data
  console.info(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "user.deleted",
      userId: identityProviderId,
      userFound: wasKnown,
      apiKeysRevoked: revokedCount,
      apiKeysDeleted: erased.apiKeysDeleted,
      apiKeysKeptForWorkspaces: erased.apiKeysKept,
      usageEventsDeleted: erased.usageEvents,
      providerKeysDeleted: erased.providerKeys,
      preferencesDeleted: erased.preferences,
      userTombstoned: true,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Revoke the direct workspace keys a member created in an organization before
 * `before`, and evict them from the gateway.
 *
 * A workspace key is one owned by the organization (`organization_id`), which
 * takes an admin, or a legacy key scoped only to one of its Synapse workspace
 * resources, which takes a member. `lostRole` picks which go: `member` (they
 * left) revokes both, `admin` (they were demoted to member) only the owned
 * ones. Product keys billed to the organization are left alone: the product
 * that provisioned them decides who may use them. The cutoff is the event's time, capped at now, so a replayed
 * or late event cannot revoke a key created after the change it reports.
 * Idempotent: already revoked keys are skipped
 */
const revokeMemberWorkspaceKeys = async ({
  organizationId,
  identityProviderId,
  before,
  lostRole,
}: {
  organizationId: string;
  identityProviderId: string;
  before: Date;
  lostRole: "member" | "admin";
}): Promise<{ userFound: boolean; revoked: number }> => {
  const [user] = await dbPool
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.identityProviderId, identityProviderId))
    .limit(1);

  if (!user) return { userFound: false, revoked: 0 };

  // Resource-scoped legacy keys only need membership, so a demotion keeps them
  const workspaceIds =
    lostRole === "member"
      ? (
          await dbPool
            .select({ id: workspaceTable.id })
            .from(workspaceTable)
            .where(eq(workspaceTable.organizationId, organizationId))
        ).map((w) => w.id)
      : [];

  const cutoff = new Date(Math.min(before.getTime(), Date.now()));
  const now = new Date().toISOString();

  const revoked = await dbPool
    .update(apiKeyTable)
    .set({ revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(apiKeyTable.userId, user.id),
        isNull(apiKeyTable.appId),
        isNull(apiKeyTable.revokedAt),
        lt(apiKeyTable.createdAt, cutoff.toISOString()),
        or(
          eq(apiKeyTable.organizationId, organizationId),
          ...(workspaceIds.length > 0
            ? [inArray(apiKeyTable.workspaceId, workspaceIds)]
            : []),
        ),
      ),
    )
    .returning({ keyHash: apiKeyTable.keyHash });
  evictKeys(revoked.map((k) => k.keyHash));

  return { userFound: true, revoked: revoked.length };
};

/**
 * Handle a member leaving or being removed from an organization: the
 * workspace keys they created there stop working
 */
export const handleMemberRemoved = async (
  payload: MemberRemovedPayload,
): Promise<void> => {
  const { organizationId, userId, timestamp } = payload;

  const result = await revokeMemberWorkspaceKeys({
    organizationId,
    identityProviderId: userId,
    before: new Date(timestamp),
    lostRole: "member",
  });

  // Receipt line: only opaque ids and counts
  console.info(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "member.removed",
      organizationId,
      userId,
      userFound: result.userFound,
      apiKeysRevoked: result.revoked,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Handle a member's role change: dropping below admin revokes the workspace
 * keys they created there, since only an admin may hold one. Without the new
 * role there is nothing to decide here; resolve-key's live check of the
 * creator's role still refuses the keys
 */
export const handleMemberRoleChanged = async (
  payload: MemberRoleChangedPayload,
): Promise<void> => {
  const { organizationId, userId, newRole, timestamp } = payload;

  if (!newRole) {
    console.warn(
      `[IDP] member.role_changed for org ${organizationId} carries no newRole, key revocation skipped`,
    );
    return;
  }

  if (KEY_HOLDER_ROLES.includes(newRole)) return;

  const result = await revokeMemberWorkspaceKeys({
    organizationId,
    identityProviderId: userId,
    before: new Date(timestamp),
    lostRole: "admin",
  });

  console.info(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "member.role_changed",
      organizationId,
      userId,
      newRole,
      userFound: result.userFound,
      apiKeysRevoked: result.revoked,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Whether a payload's ids and time are well formed. Ids are UUID columns, so
 * a malformed one is refused up front instead of failing the query on every
 * retry, and a membership event without a parseable time cannot be bounded
 * against replays. Clock skew between Gatekeeper and this database can leave
 * a key made in the moment before the change unrevoked; resolve-key's live
 * check of the creator still refuses it
 */
const isWellFormed = (body: IDPWebhookPayload): boolean => {
  if (typeof body !== "object" || body === null) return false;

  const isUuid = (value: unknown) =>
    typeof value === "string" && UUID_PATTERN.test(value);

  switch (body.eventType) {
    case "user.deleted":
      return isUuid(body.userId);
    case "organization.deleted":
      return isUuid(body.organizationId);
    case "member.removed":
    case "member.role_changed":
      return (
        isUuid(body.userId) &&
        isUuid(body.organizationId) &&
        typeof body.timestamp === "string" &&
        !Number.isNaN(Date.parse(body.timestamp))
      );
    default:
      return true;
  }
};

/**
 * IDP webhook receiver.
 * Receives account and organization lifecycle events from the IDP.
 *
 * This handler:
 * 1. Verifies HMAC-SHA256 signature
 * 2. Processes account and organization lifecycle events
 */
const idpWebhook = new Elysia().post(
  "/idp",
  async ({ request, headers, set }) => {
    const signature = headers["x-idp-signature"];
    if (!AUTH_WEBHOOK_SECRET) {
      set.status = 503;
      return { error: "Webhook handler not configured" };
    }

    try {
      const rawBody = await request.text();

      // verify signature
      if (signature) {
        const isValid = verifySignature(
          rawBody,
          signature,
          AUTH_WEBHOOK_SECRET,
        );

        if (!isValid) {
          set.status = 401;
          return { error: "Invalid signature" };
        }
      } else {
        set.status = 401;
        return { error: "Missing signature" };
      }

      let body: IDPWebhookPayload;
      try {
        body = JSON.parse(rawBody) as IDPWebhookPayload;
      } catch {
        set.status = 400;
        return { error: "Invalid payload" };
      }

      if (!isWellFormed(body)) {
        set.status = 400;
        return { error: "Invalid payload" };
      }

      switch (body.eventType) {
        case "organization.deleted":
          await handleOrganizationDeleted(body);
          break;
        case "user.deleted":
          await handleUserDeleted(body);
          break;
        case "member.removed":
          await handleMemberRemoved(body);
          break;
        case "member.role_changed":
          await handleMemberRoleChanged(body);
          break;
        default:
          console.warn(
            `Unknown IDP event type: ${String((body as { eventType?: unknown }).eventType)}`,
          );
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      console.error("Error processing IDP webhook:", describeError(err));
      set.status = 500;
      return { error: "Internal Server Error" };
    }
  },
  {
    headers: t.Object({
      "x-idp-signature": t.Optional(t.String()),
      "x-idp-event": t.Optional(t.String()),
    }),
  },
);

export default idpWebhook;
