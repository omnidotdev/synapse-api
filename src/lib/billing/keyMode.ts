import type { EntitlementsResponse } from "@omnidotdev/providers/billing";

/**
 * Key modes a workspace admin may choose when creating a key.
 *
 * - `byok`: the gateway calls providers with the workspace's own provider
 *   keys, so Omni pays nothing upstream
 * - `managed`: the gateway calls providers with Omni's keys and charges the
 *   workspace's prepaid credit wallet. The gateway reserves each request's
 *   cost before serving it and refuses it at zero balance or when billing is
 *   unreachable
 */
type UserKeyMode = "byok" | "managed";

export type KeyModeDecision =
  | { ok: true; mode: UserKeyMode }
  | {
      ok: false;
      code: "BAD_USER_INPUT" | "FORBIDDEN" | "SERVICE_UNAVAILABLE";
      message: string;
    };

/**
 * Decide whether a workspace may create a key in `mode`.
 *
 * A managed key spends real money on Omni's provider accounts, so it is
 * allowed only when Aether says the workspace is on a plan with managed
 * credits. With no answer from billing it is refused (fail closed); a BYOK
 * key never depends on billing.
 *
 * Self-contained on purpose: the GraphQL schema export inlines this function,
 * so it may not reference module-level values
 */
export const decideKeyMode = (
  mode: string,
  entitlements: EntitlementsResponse | null,
): KeyModeDecision => {
  if (mode !== "byok" && mode !== "managed") {
    return {
      ok: false,
      code: "BAD_USER_INPUT",
      message: 'Invalid key mode. Use "byok" or "managed"',
    };
  }

  if (mode === "byok") return { ok: true, mode };

  if (!entitlements) {
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "Billing is unavailable right now. Try again in a minute",
    };
  }

  const tier = entitlements.entitlements?.find(
    (e) => e.featureKey === "tier",
  )?.value;

  // Tiers whose plan includes pay-as-you-go managed credits
  // catalog-snapshot: synapse features "Pay-as-you-go managed credits" (omni-api planConfigs.ts)
  if (tier !== "pro" && tier !== "team") {
    return {
      ok: false,
      code: "FORBIDDEN",
      message:
        "Credit-billed keys come with Synapse Pro and Team. Upgrade, or create a key that uses your own provider keys",
    };
  }

  return { ok: true, mode };
};
