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
 * Record the billing account behind every entitlements answer a provider
 * gives, so every read (plugins, routes, generated plans) is covered without
 * each call site doing it.
 * @param provider - Billing provider, wrapped in place.
 * @returns The same provider.
 */
export const trackBillingAccounts = <P extends BillingProvider>(
  provider: P,
): P => {
  const getEntitlements = provider.getEntitlements.bind(provider);
  const getEntitlementsResult = provider.getEntitlementsResult.bind(provider);

  provider.getEntitlements = async (entityType, entityId, ...rest) => {
    const entitlements = await getEntitlements(entityType, entityId, ...rest);
    recordBillingAccount(entityType, entityId, entitlements);
    return entitlements;
  };

  provider.getEntitlementsResult = async (entityType, entityId, ...rest) => {
    const result = await getEntitlementsResult(entityType, entityId, ...rest);
    if (result.status === "success")
      recordBillingAccount(entityType, entityId, result.data);
    return result;
  };

  return provider;
};
