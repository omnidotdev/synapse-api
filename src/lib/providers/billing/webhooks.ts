import { createHmac, timingSafeEqual } from "node:crypto";

import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import {
  billingAccountEntities,
  clearCachedEntitlements,
  entitlementCacheTarget,
  entityKey,
  identityProviderUserIdOf,
  organizationIdOf,
  userEntitlementCacheTarget,
} from "lib/billing/billingAccounts";
import { forget } from "lib/billing/lastKnownEntitlements";
import { BILLING_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { userTable } from "lib/db/schema";
import { publish } from "lib/events/publisher";
import describeError from "lib/logging/describeError";
import { billing } from "lib/providers";

import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers/billing";
import type {
  BillingEntity,
  IdentityProviderUserId,
} from "lib/billing/billingAccounts";
import type { PlanTier } from "lib/config/plans.config";

/** Synapse app ID for entitlements */
const APP_ID = "synapse";

/** Entitlement events that change an entity's limits */
const ENTITLEMENT_EVENT_TYPES = new Set([
  "entitlement.created",
  "entitlement.updated",
  "entitlement.deleted",
]);

/** The billing provider calls this receiver makes */
type WebhookBilling = Pick<
  BillingProvider,
  "getEntitlementsResult" | "invalidateCache"
>;

/**
 * The plan a user's Synapse entitlements grant: the paid tier they name, else
 * free (no billing account, or no paid tier)
 */
const planFromEntitlements = (
  entitlements: EntitlementsResponse | null,
): PlanTier => {
  const tier = entitlements?.entitlements?.find(
    (e) => e.featureKey === "tier",
  )?.value;

  return tier === "pro" || tier === "team" ? tier : "free";
};

/** An entitlement change, reduced to what this receiver acts on */
interface EntitlementChange {
  eventType: string;
  productId?: string;
  billingAccountId?: string;
  entity?: BillingEntity;
  featureKey?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * Read an entitlement change from a Vortex delivery. Accepts the CloudEvent
 * envelope (`type: "aether.entitlement.*"`, ids under `data`) and the flat
 * shape a subscription transform produces (`eventType`, `billingAccountId`,
 * `entityType`/`entityId`, `productId`).
 * @returns The change, or null when the payload names no billing account or
 * entity to invalidate.
 */
const parseEntitlementChange = (body: unknown): EntitlementChange | null => {
  if (!isRecord(body)) return null;

  const isEnvelope = isRecord(body.data) && nonEmptyString(body.type);
  const data = isEnvelope ? (body.data as Record<string, unknown>) : body;

  // The subscription only carries `aether.entitlement.*`, and a transform run
  // on the bare event data has no type to copy, so an untyped delivery is
  // still an entitlement change
  const eventType =
    nonEmptyString(body.eventType) ??
    nonEmptyString(body.type)?.replace(/^aether\./, "") ??
    "entitlement.updated";

  const entityType = nonEmptyString(data.entityType);
  const entityId = nonEmptyString(data.entityId);
  // Only the event's own data names the customer workspace: the envelope
  // `organizationid` is the platform org that emitted it
  const organizationId = nonEmptyString(data.organizationId);

  const billingAccountId =
    nonEmptyString(data.billingAccountId) ??
    (entityType === "billingAccount" ? entityId : undefined);

  let entity: BillingEntity | undefined;

  // Aether names a workspace by its organization id and a user by their
  // identity provider id, the ids the read path caches under
  if (organizationId)
    entity = entitlementCacheTarget(organizationIdOf({ organizationId }));
  else if (entityType === "organization" && entityId)
    entity = entitlementCacheTarget(
      organizationIdOf({ organizationId: entityId }),
    );
  else if (entityType === "user" && entityId)
    entity = userEntitlementCacheTarget(
      identityProviderUserIdOf({ identityProviderId: entityId }),
    );

  if (!billingAccountId && !entity) return null;

  return {
    eventType,
    productId: nonEmptyString(data.productId) ?? nonEmptyString(data.appId),
    billingAccountId,
    entity,
    featureKey: nonEmptyString(data.featureKey),
  };
};

/**
 * Verify HMAC-SHA256 signature from the billing service.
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
 * Copy a user's current Synapse plan, re-read from Aether, into `user.plan`.
 * Re-reading (rather than applying the event's value) keeps a retried or
 * out-of-order delivery from moving the plan back to an older tier; when
 * Aether is unreachable the plan is left as is.
 */
const syncUserPlan = async (
  provider: WebhookBilling,
  identityProviderId: IdentityProviderUserId,
): Promise<void> => {
  const target = userEntitlementCacheTarget(identityProviderId);
  const result = await provider.getEntitlementsResult(
    target.entityType,
    target.entityId,
    APP_ID,
  );
  if (result.status === "unavailable") return;

  await dbPool
    .update(userTable)
    .set({
      plan: planFromEntitlements(
        result.status === "success" ? result.data : null,
      ),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(userTable.identityProviderId, identityProviderId));
};

/**
 * Act on a Synapse entitlement change: drop the cached (and outage-remembered)
 * entitlements of the entity it names and of every entity read under its
 * billing account, sync each affected user's plan from Aether, and announce
 * the change per entity.
 */
const applyEntitlementChange = async (
  provider: WebhookBilling,
  change: EntitlementChange,
): Promise<void> => {
  const dropped = new Map<string, BillingEntity>();

  if (change.entity) dropped.set(entityKey(change.entity), change.entity);
  if (change.billingAccountId)
    for (const entity of billingAccountEntities(change.billingAccountId))
      dropped.set(entityKey(entity), entity);

  let cleared = 0;
  for (const entity of dropped.values()) {
    cleared += clearCachedEntitlements(provider, entity);
    forget(entity.entityType, entity.entityId);
  }

  // biome-ignore lint/suspicious/noConsole: webhook logging
  console.log(
    `Entitlement ${change.eventType} cleared ${cleared} cached limit entries for ${dropped.size} workspace(s)`,
  );

  for (const { entityType, entityId } of dropped.values()) {
    if (entityType === "user")
      await syncUserPlan(provider, entityId).catch((err) =>
        console.error("Failed to sync user.plan:", describeError(err)),
      );

    void publish({
      type: "synapse.entitlement.changed",
      source: "omni.synapse",
      organizationId: entityId,
      subject: entityId,
      data: {
        eventType: change.eventType,
        entityType,
        entityId,
        productId: change.productId,
        featureKey: change.featureKey,
      },
    });
  }
};

/**
 * Process an entitlement webhook event from the billing service, as delivered
 * by Vortex. Verifies HMAC-SHA256 signature, drops the cached entitlements of
 * the entities whose Synapse entitlements changed, and syncs user plan tier.
 */
async function processWebhook(
  provider: WebhookBilling,
  request: Request,
  signature?: string,
) {
  if (!BILLING_WEBHOOK_SECRET) {
    console.warn(
      "BILLING_WEBHOOK_SECRET not set - rejecting unverifiable webhook",
    );
    return { status: 403, body: { error: "Webhook secret not configured" } };
  }

  try {
    const rawBody = await request.text();

    if (BILLING_WEBHOOK_SECRET && signature) {
      const isValid = verifySignature(
        rawBody,
        signature,
        BILLING_WEBHOOK_SECRET,
      );

      if (!isValid) {
        return { status: 401, body: { error: "Invalid signature" } };
      }
    } else if (BILLING_WEBHOOK_SECRET && !signature) {
      return { status: 401, body: { error: "Missing signature" } };
    }

    let body: unknown;

    try {
      body = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: "Invalid payload" } };
    }

    const change = parseEntitlementChange(body);

    if (!change) {
      console.warn("Ignored entitlement event with no billing account");
    } else if (!ENTITLEMENT_EVENT_TYPES.has(change.eventType)) {
      console.warn(`Unhandled entitlement event type: ${change.eventType}`);
    } else if (!change.productId || change.productId === APP_ID) {
      // Another product's entitlements (and tier) leave Synapse untouched, so
      // only a Synapse (or unnamed) product drops the cache
      await applyEntitlementChange(provider, change);
    }

    return { status: 200, body: { received: true } };
  } catch (err) {
    console.error("Error processing billing webhook:", describeError(err));
    return { status: 500, body: { error: "Internal Server Error" } };
  }
}

const webhookSchema = {
  headers: t.Object({
    "x-billing-signature": t.Optional(t.String()),
  }),
};

/**
 * Billing webhook receiver with both /billing and /entitlements paths.
 * @param provider - Billing provider whose cache a change drops.
 */
export const createBillingWebhook = (provider: WebhookBilling) =>
  new Elysia()
    .post(
      "/billing",
      async ({ request, headers, set }) => {
        const result = await processWebhook(
          provider,
          request,
          headers["x-billing-signature"],
        );
        set.status = result.status;
        return result.body;
      },
      webhookSchema,
    )
    .post(
      "/entitlements",
      async ({ request, headers, set }) => {
        const result = await processWebhook(
          provider,
          request,
          headers["x-billing-signature"],
        );
        set.status = result.status;
        return result.body;
      },
      webhookSchema,
    );

const billingWebhook = createBillingWebhook(billing);

export default billingWebhook;
