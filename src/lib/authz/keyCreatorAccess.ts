import type { WardenRelation } from "@omnidotdev/providers";

/** The slice of the Warden client the key creator check needs */
interface CreatorAccessChecker {
  checkPermission: (
    userId: string,
    resourceType: "organization",
    resourceId: string,
    permission: WardenRelation<"organization">,
  ) => Promise<boolean>;
}

/**
 * Whether a workspace key's creator may still use it: `allowed`, `denied`
 * (confirmed they no longer hold the relation), or `unavailable` (Warden could
 * not answer and there is no recent confirmation to stand in)
 */
type CreatorAccess = "allowed" | "denied" | "unavailable";

/** Check a key creator's relation on the organization the key acts in */
export type CheckCreatorAccess = (
  identityProviderId: string,
  organizationId: string,
  relation: WardenRelation<"organization">,
) => Promise<CreatorAccess>;

/**
 * How long a confirmed answer stands in for Warden during an outage, so a
 * short PDP outage does not refuse every workspace key. A creator who leaves
 * during an outage keeps access for at most this long
 */
export const CREATOR_ACCESS_OUTAGE_GRACE_MS = 60 * 60_000;

/** Remembered confirmations before the memory is cleared */
const MAX_REMEMBERED = 10_000;

/**
 * Build the live check of a workspace key's creator.
 *
 * A key acts as its creator inside a workspace, so it must stop working once
 * the creator leaves the workspace or loses the role creating the key needed.
 * Warden answers each check (keyed by the identity provider user id, and
 * cached by the provider for a short TTL). When Warden fails, the last
 * confirmation for the same creator, workspace, and relation is honored for
 * up to `graceMs`; otherwise the key is refused. Without a Warden client the
 * check refuses in production and allows in development, like
 * `checkOrgPermission`
 */
export const createKeyCreatorAccess = ({
  authz,
  isProd,
  graceMs = CREATOR_ACCESS_OUTAGE_GRACE_MS,
  now = Date.now,
}: {
  authz: CreatorAccessChecker | null | undefined;
  isProd: boolean;
  graceMs?: number;
  now?: () => number;
}): CheckCreatorAccess => {
  /** When each (creator, organization, relation) was last confirmed */
  const confirmedAt = new Map<string, number>();

  return async (identityProviderId, organizationId, relation) => {
    if (!authz) return isProd ? "unavailable" : "allowed";

    const memoryKey = `${identityProviderId}:${organizationId}:${relation}`;

    try {
      const allowed = await authz.checkPermission(
        identityProviderId,
        "organization",
        organizationId,
        relation,
      );

      if (!allowed) {
        confirmedAt.delete(memoryKey);
        return "denied";
      }

      if (confirmedAt.size >= MAX_REMEMBERED) confirmedAt.clear();
      confirmedAt.set(memoryKey, now());

      return "allowed";
    } catch (err) {
      const lastConfirmed = confirmedAt.get(memoryKey);

      if (lastConfirmed !== undefined && now() - lastConfirmed <= graceMs) {
        console.warn(
          `[resolve-key] authorization check failed, honoring a confirmation from ${Math.round((now() - lastConfirmed) / 1000)}s ago: ${err instanceof Error ? err.message : String(err)}`,
        );
        return "allowed";
      }

      console.error(
        `[resolve-key] authorization check failed with no recent confirmation: ${err instanceof Error ? err.message : String(err)}`,
      );
      return "unavailable";
    }
  };
};
