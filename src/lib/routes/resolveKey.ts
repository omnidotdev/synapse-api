import { isWithinLimit } from "@omnidotdev/providers/billing";
import { and, eq, isNull } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { createKeyCreatorAccess } from "lib/authz/keyCreatorAccess";
import {
  identityProviderUserIdOf,
  userEntitlementCacheTarget,
} from "lib/billing/billingAccounts";
import {
  readEntitlementFlag,
  readEntitlementNumber,
} from "lib/billing/entitlementValue";
import { resolveEntitlements } from "lib/billing/lastKnownEntitlements";
import { storedProductScope } from "lib/billing/productScope";
import {
  countUserRequests,
  countWorkspaceRequests,
  startOfUtcMonth,
  workspaceBillingEntity,
} from "lib/billing/workspaceBilling";
import { GATEWAY_SECRET, isProdEnv } from "lib/config/env.config";
import { PLAN_RATE_LIMITS } from "lib/config/plans.config";
import {
  PLAN_REQUEST_LIMITS,
  REQUEST_LIMITS_FALLBACK,
  REQUEST_OVERAGE_RATE_KEY,
} from "lib/config/requestLimits.config";
import { constantTimeEqual, decrypt, hashApiKey } from "lib/crypto";
import { dbPool } from "lib/db";
import {
  apiKeyProviderTable,
  apiKeyTable,
  providerKeyTable,
  userTable,
  workspaceTable,
} from "lib/db/schema";
import describeError from "lib/logging/describeError";
import { authz, billing } from "lib/providers";
import { isVaultEnabled, resolveVaultKeys } from "lib/vault/client";

import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers/billing";
import type { CheckCreatorAccess } from "lib/authz/keyCreatorAccess";
import type { ProductScope } from "lib/billing/productScope";
import type { PlanTier } from "lib/config/plans.config";

/**
 * Enforce the direct-key `max_requests_per_month` quota (the core revenue
 * control). Returns the rejection body, or `null` when the request may proceed.
 *
 * `monthlyRequests` is the billed entity's direct request count for the current
 * calendar month (one usage_event row == one proxied request): the whole
 * workspace for a workspace key, the owner for a legacy key. A paid tier
 * that sells request overage (a positive REQUEST_OVERAGE_RATE_KEY rate) lets
 * requests through: the gateway still meters each one into Aether, which
 * invoices the requests above the allowance and enforces the spending limit.
 * Free has no payment method, so its quota is always a hard cap and the request
 * is rejected. The gateway caches resolve results for a short TTL and reports
 * usage asynchronously, so this check is approximate at TTL/flush granularity,
 * which is acceptable for a monthly quota
 */
const checkMonthlyRequestQuota = (
  monthlyRequests: number,
  entitlements: EntitlementsResponse | null,
  plan: PlanTier,
) => {
  const withinRequestQuota = isWithinLimit(
    entitlements,
    "max_requests_per_month",
    monthlyRequests,
    REQUEST_LIMITS_FALLBACK,
  );

  if (withinRequestQuota) return null;

  // Resolve whether this tier sells billable request overage. Free never
  // does. Prefer the catalog rate Aether synced onto the account, falling back
  // to the SSOT-mirrored config when Aether has not supplied it
  if (plan !== "free") {
    const overageEntitlement = entitlements?.entitlements?.find(
      (e) => e.featureKey === REQUEST_OVERAGE_RATE_KEY,
    );
    const overageCentsPer1k =
      readEntitlementNumber(overageEntitlement?.value) ??
      (PLAN_REQUEST_LIMITS[plan] ?? PLAN_REQUEST_LIMITS.free).overageCentsPer1k;

    if (overageCentsPer1k > 0) return null;
  }

  // Hard cap: reject the request with a clear over-limit response
  return {
    error: "monthly_request_limit_exceeded",
    limit: REQUEST_LIMITS_FALLBACK.max_requests_per_month[plan],
    current: monthlyRequests,
  };
};

/**
 * Derive the plan from the tier entitlement. Free when there are no
 * entitlements (no billing account, or Aether unavailable with no recent
 * answer) or the tier is not a paid one
 */
const planFromEntitlements = (
  entitlements: EntitlementsResponse | null,
): PlanTier => {
  const tier = entitlements?.entitlements?.find(
    (e) => e.featureKey === "tier",
  )?.value;

  return tier === "pro" || tier === "team" ? tier : "free";
};

/**
 * The workspace a key acts in and the relation its creator must still hold
 * there, or `null` when the key is not bound to a workspace.
 *
 * A direct workspace key (`organization_id` set, no product) was created by a
 * workspace admin, so its creator must still be one. A legacy key scoped only
 * to a Synapse workspace resource predates workspace ownership and needs its
 * creator to still be a member of that resource's workspace. Product-scoped
 * and managed keys are provisioned and checked by the product that owns them,
 * and legacy unscoped keys bill only their owner
 */
const creatorAccessRequirement = async (key: {
  appId: string | null;
  organizationId: string | null;
  workspaceId: string | null;
}): Promise<{
  organizationId: string;
  relation: "admin" | "member";
} | null> => {
  if (key.appId) return null;

  if (key.organizationId)
    return { organizationId: key.organizationId, relation: "admin" };

  if (!key.workspaceId) return null;

  const [workspace] = await dbPool
    .select({ organizationId: workspaceTable.organizationId })
    .from(workspaceTable)
    .where(eq(workspaceTable.id, key.workspaceId))
    .limit(1);

  // A resource that no longer exists binds the key to no workspace
  return workspace
    ? { organizationId: workspace.organizationId, relation: "member" }
    : null;
};

const checkKeyCreatorAccess = createKeyCreatorAccess({
  authz,
  isProd: isProdEnv,
});

/**
 * Internal endpoint for gateway API key resolution.
 * @param provider - Billing provider the key's entitlements are read through.
 * @param checkCreatorAccess - Live check that a workspace key's creator still
 * holds the role the key needs in its workspace.
 */
export const createResolveKeyRoute = (
  provider: Pick<BillingProvider, "getEntitlementsResult">,
  checkCreatorAccess: CheckCreatorAccess = checkKeyCreatorAccess,
) =>
  new Elysia().post(
    "/internal/resolve-key",
    async ({ body, headers, set }) => {
      const secret = headers["x-gateway-secret"];

      if (
        !GATEWAY_SECRET ||
        !secret ||
        !constantTimeEqual(secret, GATEWAY_SECRET)
      ) {
        set.status = 401;
        return { error: "unauthorized" };
      }

      const keyHash = hashApiKey(body.key);

      const [apiKey] = await dbPool
        .select()
        .from(apiKeyTable)
        .where(
          and(eq(apiKeyTable.keyHash, keyHash), isNull(apiKeyTable.revokedAt)),
        )
        .limit(1);

      if (!apiKey) {
        set.status = 404;
        return { error: "invalid_key" };
      }

      if (apiKey.expiresAt && new Date(apiKey.expiresAt) < new Date()) {
        set.status = 404;
        return { error: "expired_key" };
      }

      // Update last_used_at (fire-and-forget)
      const now = new Date().toISOString();

      dbPool
        .update(apiKeyTable)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(eq(apiKeyTable.id, apiKey.id))
        .execute()
        .catch(() => {});

      const [user] = await dbPool
        .select()
        .from(userTable)
        .where(eq(userTable.id, apiKey.userId))
        .limit(1);

      // A deleted account's keys are revoked, but refuse here too in case one
      // survived (defense in depth)
      if (!user || user.deletedAt) {
        set.status = 404;
        return { error: "user_not_found" };
      }

      // A workspace key acts as its creator inside the workspace, so it stops
      // working once the creator leaves or loses the role the key needs. The
      // gateway caches only successful answers, so a refusal is never cached
      const requirement = await creatorAccessRequirement(apiKey);

      if (requirement) {
        const access = await checkCreatorAccess(
          user.identityProviderId,
          requirement.organizationId,
          requirement.relation,
        );

        if (access === "denied") {
          console.warn(
            `[resolve-key] key ${apiKey.id} refused: its creator no longer holds ${requirement.relation} in its workspace`,
          );
          set.status = 404;
          return { error: "creator_access_revoked" };
        }

        if (access === "unavailable") {
          set.status = 503;
          return { error: "authorization_unavailable" };
        }
      }

      // A key provisioned by another Omni product bills that product's entity, so
      // its entitlements, tier, and quota come from the product, not the user's
      // own Synapse account
      let scope: ProductScope | null;
      try {
        scope = storedProductScope(apiKey);
      } catch (err) {
        console.error(
          `[resolve-key] invalid product scope: ${describeError(err)} (key ${apiKey.id})`,
        );
        set.status = 500;
        return { error: "key_misconfigured" };
      }

      // A direct key bills the workspace that owns it (the entity Synapse
      // checkout subscribes). Null for product keys and legacy direct keys
      const workspaceEntity = scope ? null : workspaceBillingEntity(apiKey);

      // Fetch entitlements once for plan resolution and feature checks, from the
      // entity this key bills (the product, the workspace, or the legacy key's
      // owner). During an Aether outage the entity's last definite answer stands
      // in for up to an hour (see lastKnownEntitlements)
      const billed = scope
        ? {
            entityType: scope.billingEntity.entityType,
            entityId: scope.billingEntity.entityId,
            appId: scope.appId,
          }
        : workspaceEntity
          ? {
              entityType: workspaceEntity.entityType,
              entityId: workspaceEntity.entityId,
              appId: "synapse",
            }
          : {
              ...userEntitlementCacheTarget(identityProviderUserIdOf(user)),
              appId: "synapse",
            };
      const entitlements = await resolveEntitlements(
        provider,
        billed.entityType,
        billed.entityId,
        billed.appId,
      );

      // Aether is authoritative for the tier. With no answer at all (no billing
      // account, or an outage with nothing recent remembered) the key gets free
      // limits. Never fall back to the persisted user.plan: it is the owner's
      // personal tier, which may be stale after a missed downgrade webhook and
      // never applies to a workspace or product key anyway
      const plan = planFromEntitlements(entitlements);

      // Backfill the DB so it tracks Aether's tier. Only for legacy user-billed
      // keys with an Aether answer: user.plan is the user's own Synapse tier, and
      // neither a product's nor a workspace's tier may overwrite it
      if (entitlements && !scope && !workspaceEntity && plan !== user.plan) {
        dbPool
          .update(userTable)
          .set({ plan, updatedAt: new Date().toISOString() })
          .where(eq(userTable.id, user.id))
          .execute()
          .catch(() => {});
      }

      // Enforce byok_enabled entitlement before decrypting any keys
      if (apiKey.mode === "byok") {
        const byokEntitlement = entitlements?.entitlements?.find(
          (e) => e.featureKey === "byok_enabled",
        );

        if (readEntitlementFlag(byokEntitlement?.value) === false) {
          set.status = 403;
          return { error: "byok_not_enabled" };
        }
      }

      // Enforce managed_keys_enabled entitlement for system-provisioned keys.
      // Managed keys are auto-provisioned by other Omni apps (e.g. Beacon) and
      // gated on the user's plan having managed-mode access.
      if (apiKey.mode === "managed") {
        const managedEntitlement = entitlements?.entitlements?.find(
          (e) => e.featureKey === "managed_keys_enabled",
        );

        if (readEntitlementFlag(managedEntitlement?.value) === false) {
          set.status = 403;
          return { error: "managed_keys_not_enabled" };
        }
      }

      // A product-scoped key is metered by the gateway against the product's own
      // Aether meters; usage_event counts the user's direct Synapse traffic, so the
      // Synapse monthly quota below applies to direct keys only
      if (!scope) {
        const since = startOfUtcMonth();
        const monthlyRequests = workspaceEntity
          ? await countWorkspaceRequests(
              dbPool,
              workspaceEntity.entityId,
              since,
            )
          : await countUserRequests(dbPool, apiKey.userId, since);

        const rejection = checkMonthlyRequestQuota(
          monthlyRequests,
          entitlements,
          plan,
        );

        if (rejection) {
          set.status = 429;
          return rejection;
        }
      }

      let providerKeys: { provider: string; decryptedKey: string }[] = [];

      if (apiKey.mode === "byok") {
        if (isVaultEnabled()) {
          // Resolve BYOK keys from Gatekeeper vault
          const providers = [
            "anthropic",
            "openai",
            "google",
            "groq",
            "mistral",
          ];
          const vaultKeys = await resolveVaultKeys(
            user.identityProviderId,
            providers,
          );

          providerKeys = vaultKeys.map((k) => ({
            provider: k.provider,
            decryptedKey: k.key,
          }));
        } else {
          // Fall back to local DB decryption
          const keys = await dbPool
            .select()
            .from(providerKeyTable)
            .where(eq(providerKeyTable.userId, apiKey.userId));

          providerKeys = keys.flatMap((k) => {
            try {
              return [
                { provider: k.provider, decryptedKey: decrypt(k.encryptedKey) },
              ];
            } catch {
              console.warn(
                `failed to decrypt provider key for ${k.provider}, skipping`,
              );
              return [];
            }
          });
        }
      }

      // Check per-key provider associations (works for any mode)
      const linkedProviderKeys = await dbPool
        .select({
          provider: providerKeyTable.provider,
          encryptedKey: providerKeyTable.encryptedKey,
        })
        .from(apiKeyProviderTable)
        .innerJoin(
          providerKeyTable,
          eq(apiKeyProviderTable.providerKeyId, providerKeyTable.id),
        )
        .where(eq(apiKeyProviderTable.apiKeyId, apiKey.id));

      if (linkedProviderKeys.length > 0) {
        // Per-key links take precedence over account-level BYOK keys
        providerKeys = linkedProviderKeys.flatMap((pk) => {
          try {
            return [
              { provider: pk.provider, decryptedKey: decrypt(pk.encryptedKey) },
            ];
          } catch {
            console.warn(
              `failed to decrypt linked provider key for ${pk.provider}, skipping`,
            );
            return [];
          }
        });
      }

      const rateLimits = PLAN_RATE_LIMITS[plan] ?? PLAN_RATE_LIMITS.free;

      return {
        userId: user.identityProviderId,
        workspaceId: apiKey.workspaceId,
        apiKeyId: apiKey.id,
        mode: apiKey.mode,
        plan,
        rateLimits,
        providerKeys,
        // The gateway bills usage, credits, and entitlements against this product
        // and entity. A direct key bills the gateway's own app (appId null) as
        // the workspace that owns it; only a legacy key leaves both null, which
        // the gateway bills as the key owner
        appId: scope?.appId ?? null,
        billingEntity: scope?.billingEntity ?? workspaceEntity,
      };
    },
    {
      body: t.Object({
        key: t.String(),
      }),
    },
  );

const resolveKeyRoute = createResolveKeyRoute(billing);

export default resolveKeyRoute;
