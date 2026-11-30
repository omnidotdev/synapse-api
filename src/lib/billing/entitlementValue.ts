import type { EntitlementValue } from "@omnidotdev/providers/billing";

/**
 * Read a numeric entitlement (a limit or a rate). Aether sends these as JSON
 * numbers; a numeric string is accepted too.
 * @param value - Entitlement value, or undefined when the entitlement is absent.
 * @returns The number, or undefined when absent or not a finite number, so the
 * caller applies its own fallback.
 */
export const readEntitlementNumber = (
  value: EntitlementValue | undefined,
): number | undefined => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);

    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
};

/**
 * Read a feature flag entitlement. Aether sends flags as JSON numbers (`1` on,
 * `0` off); booleans and their string forms are accepted too.
 * @param value - Entitlement value, or undefined when the entitlement is absent.
 * @returns True for `1`, `true`, `"1"` or `"true"`, false for any other present
 * value, undefined when absent so the caller applies its own fallback.
 */
export const readEntitlementFlag = (
  value: EntitlementValue | undefined,
): boolean | undefined => {
  if (value == null) return undefined;

  return value === 1 || value === true || value === "1" || value === "true";
};
