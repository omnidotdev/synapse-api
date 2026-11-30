import type {
  BillingProvider,
  EntitlementsResponse,
  EntitlementsResult,
} from "@omnidotdev/providers/billing";

/**
 * Last-known-good entitlements per billed entity.
 *
 * Aether is authoritative, but an outage must not cut a paying key off (a
 * hard free cap) nor keep a churned one on a paid tier indefinitely. Every
 * definite answer (entitlements, or no billing account) is remembered per
 * entity; during an outage the remembered answer is reused while it is under
 * an hour old, after which the entity falls to free. In-process only, so a
 * restart during an outage also falls to free
 */

/** How long a remembered answer may stand in for an unreachable Aether */
export const LAST_KNOWN_MAX_AGE_MS = 60 * 60_000;

/** Bound on remembered entities, so the map cannot grow without limit */
const MAX_ENTRIES = 10_000;

type Remembered = {
  /** Null when Aether definitely answered "no billing account" (free) */
  entitlements: EntitlementsResponse | null;
  at: number;
};

const remembered = new Map<string, Remembered>();

const remember = (key: string, value: Remembered) => {
  // Re-insert so iteration order tracks recency, then evict the oldest
  remembered.delete(key);
  remembered.set(key, value);

  if (remembered.size > MAX_ENTRIES) {
    const oldest = remembered.keys().next().value;
    if (oldest !== undefined) remembered.delete(oldest);
  }
};

/**
 * Forget every remembered answer for an entity (all products). Called when
 * Aether reports an entitlement change, so an outage right after a downgrade
 * cannot serve the tier from before it
 * @param entityType - Billed entity type.
 * @param entityId - Billed entity id.
 */
export const forget = (entityType: string, entityId: string): void => {
  const prefix = `${entityType}:${entityId}:`;

  for (const key of remembered.keys()) {
    if (key.startsWith(prefix)) remembered.delete(key);
  }
};

/**
 * Fetch an entity's entitlements, falling back to its last definite answer
 * (under an hour old) when Aether is unavailable.
 * @param provider - Billing provider.
 * @param entityType - Billed entity type (`organization` or `user`).
 * @param entityId - Billed entity id.
 * @param appId - Product the entitlements are for.
 * @param now - Clock, for tests.
 * @returns The entitlements, or null for free limits.
 */
export const resolveEntitlements = async (
  provider: Pick<BillingProvider, "getEntitlementsResult">,
  entityType: string,
  entityId: string,
  appId: string,
  now: () => number = Date.now,
): Promise<EntitlementsResponse | null> => {
  const key = `${entityType}:${entityId}:${appId}`;

  let result: EntitlementsResult;
  try {
    result = await provider.getEntitlementsResult(entityType, entityId, appId);
  } catch (err) {
    result = {
      status: "unavailable",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (result.status !== "unavailable") {
    const entitlements = result.status === "success" ? result.data : null;

    // Log when a 404 becomes the entity's answer (first sight, or replacing
    // remembered entitlements), not on every request while it stays one
    if (!entitlements && remembered.get(key)?.entitlements !== null) {
      console.warn(
        `[billing] no billing account for ${entityType} ${entityId} (${appId}), treating as free`,
      );
    }

    remember(key, { entitlements, at: now() });
    return entitlements;
  }

  const last = remembered.get(key);

  if (last && now() - last.at < LAST_KNOWN_MAX_AGE_MS) return last.entitlements;

  return null;
};
