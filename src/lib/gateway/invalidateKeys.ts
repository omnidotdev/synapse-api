import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { GATEWAY_SECRET, GATEWAY_URL } from "lib/config/env.config";
import describeError from "lib/logging/describeError";
import knownError from "lib/logging/knownError";

const INVALIDATE_PATH = "/internal/invalidate-key";

/** Per-request timeout so a slow gateway never stalls a revoke */
const REQUEST_TIMEOUT_MS = 3_000;

type LookupAll = (
  hostname: string,
  options: { all: true },
) => Promise<{ address: string; family: number }[]>;

type InvalidateDeps = {
  /** Gateway base URL; unset disables invalidation */
  gatewayUrl?: string;
  /** Shared secret the gateway checks on `/internal/*` routes */
  gatewaySecret?: string;
  fetch?: typeof fetch;
  lookup?: LookupAll;
};

type InvalidateResult = {
  /** Gateway replicas the invalidation was sent to */
  targets: number;
  /** Requests attempted (targets x key hashes) */
  attempted: number;
  /** Requests that failed or were rejected */
  failed: number;
};

/**
 * Expand the gateway base URL into one base URL per replica.
 *
 * The gateway caches resolved keys in process memory, so every replica has
 * to be told. A plain `http` URL whose hostname resolves to several addresses
 * (a headless Kubernetes Service) is fanned out to each address. An `https`
 * URL, an IP literal, or a failed lookup is used as-is, since rewriting the
 * host to an address would break TLS or there is nothing to expand
 */
export const resolveGatewayTargets = async (
  baseUrl: string,
  lookupAll: LookupAll = lookup,
): Promise<string[]> => {
  const url = new URL(baseUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");

  if (url.protocol !== "http:" || isIP(hostname)) return [baseUrl];

  try {
    const addresses = await lookupAll(hostname, { all: true });
    const unique = [...new Set(addresses.map((a) => a.address))];

    if (unique.length === 0) return [baseUrl];

    return unique.map((address) => {
      const target = new URL(baseUrl);
      target.hostname = isIP(address) === 6 ? `[${address}]` : address;
      return target.toString();
    });
  } catch {
    return [baseUrl];
  }
};

/**
 * Evict revoked API keys from the gateway's key cache.
 *
 * Without this a revoked key keeps resolving from the gateway cache until its
 * TTL lapses. Best effort: never throws, so a revoke always succeeds even
 * when the gateway is unreachable (the cache TTL is the fallback bound).
 * Failures are logged server-side
 * @param keyHashes SHA-256 hex digests of the revoked keys (as stored)
 */
export const invalidateGatewayKeys = async (
  keyHashes: string[],
  deps: InvalidateDeps = {},
): Promise<InvalidateResult> => {
  const gatewayUrl = "gatewayUrl" in deps ? deps.gatewayUrl : GATEWAY_URL;
  const gatewaySecret =
    "gatewaySecret" in deps ? deps.gatewaySecret : GATEWAY_SECRET;
  const fetchFn = deps.fetch ?? fetch;

  const hashes = [...new Set(keyHashes.filter(Boolean))];

  if (!gatewayUrl || !gatewaySecret || hashes.length === 0)
    return { targets: 0, attempted: 0, failed: 0 };

  try {
    const targets = await resolveGatewayTargets(gatewayUrl, deps.lookup);

    const requests = targets.flatMap((target) =>
      hashes.map(async (keyHash) => {
        const res = await fetchFn(new URL(INVALIDATE_PATH, target), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-gateway-secret": gatewaySecret,
          },
          body: JSON.stringify({ keyHash }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        if (!res.ok)
          throw knownError(
            "GatewayRefused",
            `gateway responded ${res.status}`,
            res.status,
          );
      }),
    );

    const results = await Promise.allSettled(requests);
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    if (rejected.length > 0) {
      console.warn(
        JSON.stringify({
          type: "gateway_key_invalidation_failed",
          targets: targets.length,
          attempted: results.length,
          failed: rejected.length,
          error: describeError(rejected[0].reason),
          timestamp: new Date().toISOString(),
        }),
      );
    }

    return {
      targets: targets.length,
      attempted: results.length,
      failed: rejected.length,
    };
  } catch (err) {
    console.warn(
      JSON.stringify({
        type: "gateway_key_invalidation_failed",
        error: describeError(err),
        timestamp: new Date().toISOString(),
      }),
    );

    return { targets: 0, attempted: hashes.length, failed: hashes.length };
  }
};
