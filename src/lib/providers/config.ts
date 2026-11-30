/**
 * Provider configs for Aether billing and Warden authorization.
 *
 * Both services reject unauthenticated service calls (401), so each config
 * carries its service key. Without the billing key, every entitlement lookup
 * silently failed and was treated as "no data"; without the authz key, every
 * workspace permission check threw.
 */

/**
 * How long a successful entitlement answer is reused. Short, so a downgrade or
 * cancellation reaches the hot path within a minute even when its webhook is
 * missed, rather than after the provider's 5 minute default
 */
export const BILLING_CACHE_TTL_MS = 60_000;

/** Aether billing provider config, or the noop provider when unset */
export const billingProviderConfig = (
  baseUrl: string | undefined,
  serviceApiKey: string | undefined,
) =>
  baseUrl
    ? {
        provider: "aether" as const,
        baseUrl,
        appId: "synapse",
        serviceApiKey,
        cacheTtlMs: BILLING_CACHE_TTL_MS,
      }
    : {};

/** Warden authz provider config, or null when authorization is not configured */
export const authzProviderConfig = (
  apiUrl: string | undefined,
  serviceKey: string | undefined,
) => (apiUrl ? { apiUrl, serviceKey, source: "synapse" } : null);
