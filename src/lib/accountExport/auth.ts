import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Who may call the account export: Gatekeeper alone, presenting
 * ACCOUNT_EXPORT_SERVICE_KEY as a bearer token. No other credential (a user's
 * access token, a Synapse API key) is ever accepted, and with the key unset every
 * call is refused
 */

/** `ok`, a missing or wrong key, or no key configured */
type ExportAuthResult = "ok" | "unauthorized" | "unconfigured";

const sha256 = (value: string) => createHash("sha256").update(value).digest();

/**
 * Check the bearer key a request presents. Both keys are hashed before the
 * constant-time comparison, so neither the comparison's time nor a length
 * check reveals anything about the configured key.
 * @param authorization - The request's Authorization header.
 * @param configuredKey - ACCOUNT_EXPORT_SERVICE_KEY, read at request time.
 * @returns Whether the caller holds the key.
 */
export const checkExportAuth = (
  authorization: string | null | undefined,
  configuredKey: string | null | undefined,
): ExportAuthResult => {
  const expected = configuredKey?.trim();
  if (!expected) return "unconfigured";

  const presented = /^Bearer (\S+)$/.exec(authorization?.trim() ?? "")?.[1];
  if (!presented) return "unauthorized";

  return timingSafeEqual(sha256(presented), sha256(expected))
    ? "ok"
    : "unauthorized";
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether an id is a UUID (Gatekeeper user and organization ids are) */
export const isUuid = (id: string): boolean => UUID.test(id);
