import type {
  BillingProvider,
  EntitlementsResponse,
} from "@omnidotdev/providers/billing";

/** An entity Aether bills and the billing provider caches entitlements by */
export interface BillingEntity {
  entityType: "organization" | "user";
  entityId: string;
}

/**
 * The billing provider cache target for a workspace (an Omni organization),
 * keyed on the organization id Aether bills. The read path caches under it and
 * an entitlement event clears it, so both derive it here and cannot drift
 * apart.
 * @param organizationId - The workspace's Omni organization id.
 */
export const entitlementCacheTarget = (
  organizationId: string,
): BillingEntity & { entityType: "organization" } => ({
  entityType: "organization",
  entityId: organizationId,
});

/**
 * The billing provider cache target for a user's own plan, keyed on the
 * identity provider user id Aether bills. Every read and clear of a user's
 * entitlements derives it here, like `entitlementCacheTarget` for workspaces.
 * @param identityProviderId - The user's identity provider id.
 */
export const userEntitlementCacheTarget = (
  identityProviderId: string,
): BillingEntity & { entityType: "user" } => ({
  entityType: "user",
  entityId: identityProviderId,
});

/**
 * Billing entities seen per Aether billing account. An entitlement event names
 * only the billing account, while the billing provider caches by entity, so
 * this maps the event back to the workspace (or user) keys it must drop.
 * Bounded, least recently read account evicted first: an evicted account only
 * waits out the provider's cache TTL for its next plan change
 */
const entitiesByBillingAccount = new Map<string, Map<string, BillingEntity>>();

/** Most billing accounts remembered at once */
const MAX_BILLING_ACCOUNTS = 10_000;

export const entityKey = (entity: BillingEntity) =>
  `${entity.entityType}:${entity.entityId}`;

/**
 * Answers the billing provider currently caches, mirrored per cache key
 * (`<entityType>:<entityId>:<productId>`), so a clear can count the live
 * entries it removed when the installed provider returns no count. A fresh
 * fetch returns a new object while a cache hit returns the cached one, so a
 * new object marks a new cache entry
 */
const cachedAnswers = new Map<
  string,
  { answer: EntitlementsResponse; expiresAt: number }
>();

/**
 * Mirror the provider's cache entry for an answer.
 * @param cacheKey - The provider's cache key for the answer.
 * @param answer - The provider's answer.
 * @param cacheTtlMs - How long the provider caches it.
 */
const mirrorCachedAnswer = (
  cacheKey: string,
  answer: EntitlementsResponse,
  cacheTtlMs: number,
): void => {
  if (cachedAnswers.get(cacheKey)?.answer === answer) return;

  cachedAnswers.delete(cacheKey);
  cachedAnswers.set(cacheKey, { answer, expiresAt: Date.now() + cacheTtlMs });

  if (cachedAnswers.size > MAX_BILLING_ACCOUNTS) {
    const oldest = cachedAnswers.keys().next().value;
    if (oldest !== undefined) cachedAnswers.delete(oldest);
  }
};

/**
 * Remember which billing account an entity's entitlements came from, so an
 * entitlement event naming that account can drop the entity's cache.
 * @param entityType - Billed entity type, as passed to the provider.
 * @param entityId - Billed entity id.
 * @param entitlements - The provider's answer for the entity.
 */
const recordBillingAccount = (
  entityType: string,
  entityId: string,
  entitlements: EntitlementsResponse | null,
): void => {
  const billingAccountId = entitlements?.billingAccountId;
  if (!billingAccountId) return;
  if (entityType !== "organization" && entityType !== "user") return;

  const entities = entitiesByBillingAccount.get(billingAccountId) ?? new Map();
  const entity: BillingEntity = { entityType, entityId };

  entities.set(entityKey(entity), entity);

  // Reinsert so map order tracks recency, then evict the stalest account
  entitiesByBillingAccount.delete(billingAccountId);
  entitiesByBillingAccount.set(billingAccountId, entities);

  if (entitiesByBillingAccount.size > MAX_BILLING_ACCOUNTS) {
    const stalest = entitiesByBillingAccount.keys().next().value;
    if (stalest !== undefined) entitiesByBillingAccount.delete(stalest);
  }
};

/**
 * The entities read under a billing account. An account never read here has
 * nothing cached to drop.
 * @param billingAccountId - Aether billing account id.
 */
export const billingAccountEntities = (
  billingAccountId: string,
): BillingEntity[] => [
  ...(entitiesByBillingAccount.get(billingAccountId)?.values() ?? []),
];

/**
 * Drop an entity's cached entitlements.
 * @param provider - Billing provider holding the cache.
 * @param entity - Entity to drop.
 * @returns How many live cached entries were removed.
 */
export const clearCachedEntitlements = (
  provider: Pick<BillingProvider, "invalidateCache">,
  { entityType, entityId }: BillingEntity,
): number => {
  const prefix = `${entityType}:${entityId}:`;
  const now = Date.now();
  let mirrored = 0;

  for (const [key, { expiresAt }] of cachedAnswers) {
    if (!key.startsWith(prefix)) continue;
    if (now <= expiresAt) mirrored++;
    cachedAnswers.delete(key);
  }

  const removed: unknown = provider.invalidateCache?.(entityType, entityId);

  // A provider that predates the count returns nothing, so the mirror stands in
  return typeof removed === "number" ? removed : mirrored;
};

/**
 * Record the billing account behind every entitlements answer a provider
 * gives, so every read (plugins, routes, generated plans) is covered without
 * each call site doing it, and mirror what the provider caches.
 * @param provider - Billing provider, wrapped in place.
 * @param cacheTtlMs - How long the provider caches an answer.
 * @returns The same provider.
 */
export const trackBillingAccounts = <P extends BillingProvider>(
  provider: P,
  cacheTtlMs: number,
): P => {
  const getEntitlements = provider.getEntitlements.bind(provider);
  const getEntitlementsResult = provider.getEntitlementsResult.bind(provider);

  const record = (
    entityType: string,
    entityId: string,
    productId: string | undefined,
    answer: EntitlementsResponse | null,
  ) => {
    // A missing account or an outage is never cached
    if (!answer) return;

    mirrorCachedAnswer(
      `${entityType}:${entityId}:${productId ?? "all"}`,
      answer,
      cacheTtlMs,
    );
    recordBillingAccount(entityType, entityId, answer);
  };

  provider.getEntitlements = async (entityType, entityId, productId, token) => {
    const entitlements = await getEntitlements(
      entityType,
      entityId,
      productId,
      token,
    );
    record(entityType, entityId, productId, entitlements);
    return entitlements;
  };

  provider.getEntitlementsResult = async (
    entityType,
    entityId,
    productId,
    token,
  ) => {
    const result = await getEntitlementsResult(
      entityType,
      entityId,
      productId,
      token,
    );
    if (result.status === "success")
      record(entityType, entityId, productId, result.data);
    return result;
  };

  return provider;
};
