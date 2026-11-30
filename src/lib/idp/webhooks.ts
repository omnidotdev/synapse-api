/**
 * IDP webhook handler for account and organization lifecycle events.
 *
 * `user.deleted` erases everything Synapse keeps for the person, and
 * `organization.deleted` erases everything keyed to the organization. Both
 * first revoke the affected API keys in their own committed step (and evict
 * them from the gateway cache), so a key stops working even if the erase
 * that follows fails. The erase runs in one transaction; on failure the
 * webhook returns 500 and the event bus retries, and every step is
 * idempotent, so a redelivery of an already-processed event is a no-op.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { and, eq, inArray, isNull, or } from "drizzle-orm";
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

type IDPWebhookPayload = OrganizationDeletedPayload | UserDeletedPayload;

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

/**
 * Handle organization deletion.
 *
 * Revokes every key the organization owns (direct keys billing it, and keys
 * scoped to its workspaces) right away, then erases those keys, their usage
 * events, and the workspaces. Keys are revoked rather than left to the erase
 * so they stop authenticating even if the erase fails and is retried. Usage
 * events are deleted with the keys they reference: the billing ledger lives
 * in the billing service, and a deleted organization has no allowance left to
 * count against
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

  const ownedByOrganization =
    workspaceIds.length > 0
      ? or(
          eq(apiKeyTable.organizationId, organizationId),
          inArray(apiKeyTable.workspaceId, workspaceIds),
        )
      : eq(apiKeyTable.organizationId, organizationId);

  // Step 1, committed on its own: the keys stop working now
  const revokedKeys = await dbPool
    .update(apiKeyTable)
    .set({ revokedAt: new Date().toISOString() })
    .where(and(ownedByOrganization, isNull(apiKeyTable.revokedAt)))
    .returning({ keyHash: apiKeyTable.keyHash });

  // Evict the revoked keys from the gateway's key cache once committed
  // (best-effort, never fails the webhook)
  void invalidateGatewayKeys(revokedKeys.map((k) => k.keyHash));

  // Step 2: erase, all or nothing
  const erased = await dbPool.transaction(async (tx) => {
    const keys = await tx
      .select({ id: apiKeyTable.id })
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
      usageEvents: usageEvents.length,
      apiKeys: apiKeys.length,
      workspaces: removedWorkspaces.length,
    };
  });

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
 * Handle account deletion.
 *
 * Revokes all of the person's API keys right away, then erases what Synapse
 * keeps for them: usage events, provider keys, preferences, API keys, and the
 * local user record (which mirrors their email and name). Every type is hard
 * deleted: provider keys are third-party secrets, preferences and the user
 * record are personal data with no use once the account is gone, and usage
 * events identify the person while the billing ledger lives in the billing
 * service. Keys are revoked first so they stop authenticating even if the
 * erase fails and is retried. Rows of other users and organizations are
 * never touched: every delete is keyed to this user's id or their keys
 */
export const handleUserDeleted = async (
  payload: UserDeletedPayload,
): Promise<void> => {
  const { userId: identityProviderId } = payload;

  const [user] = await dbPool
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.identityProviderId, identityProviderId))
    .limit(1);

  let revokedCount = 0;
  let erased = {
    usageEvents: 0,
    providerKeys: 0,
    preferences: 0,
    apiKeys: 0,
    users: 0,
  };

  if (user) {
    // Step 1, committed on its own: the keys stop working now
    const revokedKeys = await dbPool
      .update(apiKeyTable)
      .set({ revokedAt: new Date().toISOString() })
      .where(
        and(eq(apiKeyTable.userId, user.id), isNull(apiKeyTable.revokedAt)),
      )
      .returning({ keyHash: apiKeyTable.keyHash });
    revokedCount = revokedKeys.length;

    // Evict the revoked keys from the gateway's key cache once committed
    // (best-effort, never fails the webhook)
    void invalidateGatewayKeys(revokedKeys.map((k) => k.keyHash));

    // Step 2: erase, all or nothing
    erased = await dbPool.transaction(async (tx) => {
      const keys = await tx
        .select({ id: apiKeyTable.id })
        .from(apiKeyTable)
        .where(eq(apiKeyTable.userId, user.id));
      const keyIds = keys.map((k) => k.id);

      const usageEvents = await tx
        .delete(usageEventTable)
        .where(
          keyIds.length > 0
            ? or(
                eq(usageEventTable.userId, user.id),
                inArray(usageEventTable.apiKeyId, keyIds),
              )
            : eq(usageEventTable.userId, user.id),
        )
        .returning({ id: usageEventTable.id });

      // Deleting provider and API keys cascades their api_key_provider links
      const providerKeys = await tx
        .delete(providerKeyTable)
        .where(eq(providerKeyTable.userId, user.id))
        .returning({ id: providerKeyTable.id });

      const preferences = await tx
        .delete(userPreferenceTable)
        .where(eq(userPreferenceTable.userId, user.id))
        .returning({ id: userPreferenceTable.id });

      const apiKeys = await tx
        .delete(apiKeyTable)
        .where(eq(apiKeyTable.userId, user.id))
        .returning({ id: apiKeyTable.id });

      const users = await tx
        .delete(userTable)
        .where(eq(userTable.id, user.id))
        .returning({ id: userTable.id });

      return {
        usageEvents: usageEvents.length,
        providerKeys: providerKeys.length,
        preferences: preferences.length,
        apiKeys: apiKeys.length,
        users: users.length,
      };
    });
  }

  // Receipt line: only opaque ids and counts, never personal data
  console.info(
    JSON.stringify({
      type: "idp_webhook_processed",
      event: "user.deleted",
      userId: identityProviderId,
      apiKeysRevoked: revokedCount,
      apiKeysDeleted: erased.apiKeys,
      usageEventsDeleted: erased.usageEvents,
      providerKeysDeleted: erased.providerKeys,
      preferencesDeleted: erased.preferences,
      usersDeleted: erased.users,
      timestamp: new Date().toISOString(),
    }),
  );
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

      const body = JSON.parse(rawBody) as IDPWebhookPayload;

      // Ids are UUID columns: refuse a malformed one up front instead of
      // failing the query (the bus dead-letters a 4xx after its retries)
      const targetId =
        body.eventType === "user.deleted" ? body.userId : body.organizationId;
      if (
        (body.eventType === "user.deleted" ||
          body.eventType === "organization.deleted") &&
        !(typeof targetId === "string" && UUID_PATTERN.test(targetId))
      ) {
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
        default:
          console.warn(
            `Unknown IDP event type: ${String((body as { eventType?: unknown }).eventType)}`,
          );
      }

      set.status = 200;
      return { received: true };
    } catch (err) {
      console.error("Error processing IDP webhook:", err);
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
