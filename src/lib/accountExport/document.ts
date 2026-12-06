import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

import {
  apiKeyProviderTable,
  apiKeyTable,
  providerKeyTable,
  usageEventTable,
  userPreferenceTable,
  userTable,
  workspaceTable,
} from "lib/db/schema";
import {
  isoTimestamp,
  lazy,
  pagedRows,
  streamedList,
  streamedObject,
} from "./jsonStream";

import type { SQL } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type * as schema from "lib/db/schema";
import type { JsonValue, Streamable } from "./jsonStream";

/**
 * Synapse's part of a person's "Download your data" archive.
 *
 * Ownership follows the account and organization deletion handlers
 * (lib/idp/webhooks): `user` holds the person's account, preferences, provider
 * key settings (BYOK), and the API keys billed to the person themself (legacy
 * direct keys and product keys billed to the user) with their usage.
 * `workspace` holds their personal workspace, which is a Gatekeeper
 * organization: its Synapse workspaces, the API keys it owns (direct keys
 * created in it, keys scoped to its workspaces, product keys billed to it)
 * and their usage. Never carries a key's value or hash, a provider key, or a
 * profile picture URL
 */

/** Any drizzle db over the Synapse schema (pool, test db, or a transaction) */
type ExportDb = PgDatabase<NodePgQueryResultHKT, typeof schema>;

const PRODUCT = "Synapse";

/** What the export leaves out, and how to get it otherwise */
const NOT_INCLUDED: { what: string; how: string }[] = [
  {
    what: "API key values",
    how: "Synapse keeps only a one-way hash of each key and shows the key once, when it is created. The export lists each key's name, last four characters and dates; create a new key in Synapse if you need one.",
  },
  {
    what: "Your AI provider keys (bring your own key)",
    how: "They are stored encrypted and never leave Synapse; the export lists which providers you connected and your model settings. View or reissue the keys with each provider.",
  },
  {
    what: "Prompts and responses",
    how: "Synapse does not store the content of requests or responses; usage history records only the provider, model, token counts and cost. A response you ask the gateway to cache is kept for at most an hour and then deleted, so there is nothing to export.",
  },
  {
    what: "Credits, subscriptions and invoices",
    how: "Omni's billing service keeps them, and they are in the billing part of this archive.",
  },
  {
    what: "API keys and usage of team workspaces",
    how: "They belong to that workspace rather than your personal workspace. Contact Omni support if you need them.",
  },
  {
    what: "Your profile picture",
    how: "Synapse keeps only a link to the picture on your Omni account; it is in the Omni account part of this archive.",
  },
];

type ApiKeyRow = typeof apiKeyTable.$inferSelect;
type UsageRow = typeof usageEventTable.$inferSelect;

/** Keys billed to the person themself: neither a workspace's nor an organization's */
const personalKeys = (internalUserId: string): SQL | undefined =>
  and(
    eq(apiKeyTable.userId, internalUserId),
    isNull(apiKeyTable.organizationId),
    isNull(apiKeyTable.workspaceId),
    or(
      isNull(apiKeyTable.billingEntityType),
      ne(apiKeyTable.billingEntityType, "organization"),
    ),
  );

/** The Synapse workspaces of an organization */
const organizationWorkspaceIds = (db: ExportDb, organizationId: string) =>
  db
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .where(eq(workspaceTable.organizationId, organizationId));

/** Keys an organization owns, as its deletion handler counts them */
const organizationKeys = (db: ExportDb, organizationId: string) =>
  or(
    eq(apiKeyTable.organizationId, organizationId),
    and(
      eq(apiKeyTable.billingEntityType, "organization"),
      eq(apiKeyTable.billingEntityId, organizationId),
    ),
    inArray(
      apiKeyTable.workspaceId,
      organizationWorkspaceIds(db, organizationId),
    ),
  );

/** API keys matching `where`, oldest first, each with its linked providers */
const apiKeys = (db: ExportDb, where: SQL | undefined) =>
  streamedList(async function* () {
    for await (const row of pagedRows<ApiKeyRow>((last, limit) =>
      db
        .select()
        .from(apiKeyTable)
        .where(
          and(
            where,
            last
              ? sql`(${apiKeyTable.createdAt}, ${apiKeyTable.id}) > (${last.createdAt}::timestamptz, ${last.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(apiKeyTable.createdAt), asc(apiKeyTable.id))
        .limit(limit),
    )) {
      const links = await db
        .select({ provider: providerKeyTable.provider })
        .from(apiKeyProviderTable)
        .innerJoin(
          providerKeyTable,
          eq(providerKeyTable.id, apiKeyProviderTable.providerKeyId),
        )
        .where(eq(apiKeyProviderTable.apiKeyId, row.id))
        .orderBy(asc(providerKeyTable.provider));

      yield {
        id: row.id,
        name: row.name,
        // the last four characters, as Synapse shows them; never the key
        hint: row.keyHint,
        mode: row.mode,
        // the Omni product a provisioned key bills, null for a Synapse key
        product: row.appId,
        organizationId: row.organizationId,
        workspaceId: row.workspaceId,
        providerKeys: links.map((link) => link.provider),
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
        lastUsedAt: isoTimestamp(row.lastUsedAt),
        expiresAt: isoTimestamp(row.expiresAt),
        revokedAt: isoTimestamp(row.revokedAt),
      };
    }
  });

/** Usage events matching `where`, oldest first, a page at a time */
const usage = (db: ExportDb, where: SQL | undefined) =>
  streamedList(async function* () {
    for await (const row of pagedRows<UsageRow>((last, limit) =>
      db
        .select()
        .from(usageEventTable)
        .where(
          and(
            where,
            last
              ? sql`(${usageEventTable.createdAt}, ${usageEventTable.id}) > (${last.createdAt}::timestamptz, ${last.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(usageEventTable.createdAt), asc(usageEventTable.id))
        .limit(limit),
    ))
      yield {
        apiKeyId: row.apiKeyId,
        workspaceId: row.workspaceId,
        provider: row.provider,
        model: row.model,
        modality: row.modality,
        mode: row.mode,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        costCents: row.costCents,
        occurredAt: isoTimestamp(row.createdAt),
      } satisfies JsonValue;
  });

/** The person's Synapse account, read up front */
type Account = typeof userTable.$inferSelect | null;

/**
 * Read the person's account. Run before the response starts, so a database
 * that cannot be reached fails the request with an error status instead of a
 * cut-off stream.
 * @param db - Database.
 * @param userId - Gatekeeper user id (Synapse's identity provider id).
 */
export const readAccount = async (
  db: ExportDb,
  userId: string,
): Promise<Account> => {
  const [account] = await db
    .select()
    .from(userTable)
    .where(eq(userTable.identityProviderId, userId));
  return account ?? null;
};

/** The records tied to the person themself */
const userSection = (
  db: ExportDb,
  userId: string,
  account: Account,
): Streamable => {
  // Synapse never saw the person: nothing else can be theirs
  if (!account)
    return {
      id: userId,
      account: null,
      preferences: null,
      providerKeys: [],
      apiKeys: [],
      usage: [],
    };

  return streamedObject({
    id: userId,
    account: {
      email: account.email,
      name: account.name,
      plan: account.plan,
      createdAt: isoTimestamp(account.createdAt),
      updatedAt: isoTimestamp(account.updatedAt),
      deletedAt: isoTimestamp(account.deletedAt),
    },
    preferences: lazy(async () => {
      const [row] = await db
        .select()
        .from(userPreferenceTable)
        .where(eq(userPreferenceTable.userId, account.id));
      return row
        ? {
            defaultProvider: row.defaultProvider,
            notifyUsageThreshold: row.notifyUsageThreshold,
            notifyKeyExpiry: row.notifyKeyExpiry,
            updatedAt: isoTimestamp(row.updatedAt),
          }
        : null;
    }),
    // which providers they brought their own key for, never the key or hint
    providerKeys: lazy(async () =>
      (
        await db
          .select()
          .from(providerKeyTable)
          .where(eq(providerKeyTable.userId, account.id))
          .orderBy(asc(providerKeyTable.provider))
      ).map((row) => ({
        provider: row.provider,
        modelPreference: row.modelPreference,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
      })),
    ),
    apiKeys: apiKeys(db, personalKeys(account.id)),
    usage: usage(
      db,
      inArray(
        usageEventTable.apiKeyId,
        db
          .select({ id: apiKeyTable.id })
          .from(apiKeyTable)
          .where(personalKeys(account.id)),
      ),
    ),
  });
};

/** The personal workspace's content */
const workspaceSection = (db: ExportDb, organizationId: string): Streamable =>
  streamedObject({
    id: organizationId,
    workspaces: lazy(async () =>
      (
        await db
          .select()
          .from(workspaceTable)
          .where(eq(workspaceTable.organizationId, organizationId))
          .orderBy(asc(workspaceTable.createdAt), asc(workspaceTable.id))
      ).map((row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        description: row.description,
        createdAt: isoTimestamp(row.createdAt),
        updatedAt: isoTimestamp(row.updatedAt),
      })),
    ),
    apiKeys: apiKeys(db, organizationKeys(db, organizationId)),
    usage: usage(
      db,
      or(
        inArray(
          usageEventTable.apiKeyId,
          db
            .select({ id: apiKeyTable.id })
            .from(apiKeyTable)
            .where(organizationKeys(db, organizationId)),
        ),
        inArray(
          usageEventTable.workspaceId,
          organizationWorkspaceIds(db, organizationId),
        ),
      ),
    ),
  });

/**
 * The export document, read from the database as it is written.
 * @param db - Database.
 * @param input - Who and what to export, the account read up front, and the time.
 */
export const exportDocument = (
  db: ExportDb,
  {
    userId,
    personalWorkspaceId,
    account,
    now,
  }: {
    userId: string;
    personalWorkspaceId: string | undefined;
    account: Account;
    now: Date;
  },
): Streamable => ({
  product: PRODUCT,
  exportedAt: now.toISOString(),
  user: userSection(db, userId, account),
  workspace: personalWorkspaceId
    ? workspaceSection(db, personalWorkspaceId)
    : null,
  notIncluded: NOT_INCLUDED,
});
