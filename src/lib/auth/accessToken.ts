import {
  ACCESS_TOKEN_ERROR,
  AuthenticationError,
  createAccessTokenVerifier,
  isJwtFormat,
} from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import ms from "ms";

import {
  AUTH_BASE_URL,
  authAudiences,
  enforceAuthAudience,
} from "lib/config/env.config";

import type {
  AccessTokenVerifier,
  AccessTokenVerifierConfig,
  UserInfoClaims,
} from "@omnidotdev/providers/auth";

/**
 * Gatekeeper access token checks for the user-facing routes (GraphQL,
 * `/usage/me`, `/credits/me/balance`).
 *
 * Synapse's web sessions carry opaque access tokens (synapse-app has no
 * Gatekeeper resource), validated by userinfo. A JWT access token must name
 * one of `AUTH_AUDIENCE`: this API's own, plus Beacon's gateway audience,
 * because beacon-app manages a member's provider keys through this API with
 * its own session token. A token minted for any other Omni API, or for a
 * third-party app the user approved for another product, is refused without a
 * userinfo call.
 *
 * The `x-omni-user-token` header products send with AI requests is read by
 * the gateway, not here, and only to look up the "Help improve Omni's AI"
 * choice: it never authenticates a call to this API.
 *
 * In `log` mode (`AUTH_AUDIENCE_MODE`, the default) a JWT refused for its
 * audience is still accepted the way it was before this check (signature,
 * issuer and userinfo) and one warning line logs its `aud` and `azp`. Every
 * other refusal applies in both modes
 */

type SynapseTokenVerifierConfig = {
  /** Gatekeeper base URL, also the expected issuer */
  authBaseUrl: string;
  /** Audiences a JWT access token must name */
  audiences: readonly string[];
  /** Whether an audience refusal is enforced or only logged */
  enforce: boolean;
  /** Userinfo cache */
  queryClient: QueryClient;
  /** Key set override (tests) */
  jwks?: AccessTokenVerifierConfig["jwks"];
  /** Fetch override (tests) */
  fetch?: typeof fetch;
};

/** Most log-mode verifiers kept, one per distinct foreign audience set */
const MAX_LEGACY_VERIFIERS = 64;

/** Read `aud` and `azp` from a JWT whose signature the verifier already checked */
const readAudience = (token: string): { aud: string[]; azp?: string } => {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as { aud?: unknown; azp?: unknown };
    const aud = (Array.isArray(payload.aud) ? payload.aud : [payload.aud])
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.replace(/\/+$/, ""));
    return {
      aud,
      azp: typeof payload.azp === "string" ? payload.azp : undefined,
    };
  } catch {
    return { aud: [] };
  }
};

/**
 * Create the user token checker
 * @param config - Identity provider URL, audiences and rollout mode
 */
const createSynapseTokenVerifier = (config: SynapseTokenVerifierConfig) => {
  const shared = {
    authBaseUrl: config.authBaseUrl,
    queryClient: config.queryClient,
    jwks: config.jwks,
    fetch: config.fetch,
  };

  const verifier = createAccessTokenVerifier({
    ...shared,
    audience: config.audiences,
  });

  // Log mode only: verifiers for the audiences tokens actually carry, so a
  // foreign token still gets its signature, issuer, expiry and userinfo
  // checked the way it did before
  const legacy = new Map<string, AccessTokenVerifier>();
  const legacyVerifier = (audiences: string[]): AccessTokenVerifier => {
    const key = [...audiences].sort().join(" ");
    let entry = legacy.get(key);
    if (!entry) {
      if (legacy.size >= MAX_LEGACY_VERIFIERS) legacy.clear();
      entry = createAccessTokenVerifier({ ...shared, audience: audiences });
      legacy.set(key, entry);
    }
    return entry;
  };

  /**
   * Verify a bearer access token and resolve its userinfo claims
   * @throws {AuthenticationError} When the token is refused or cannot be checked
   */
  const verify = async (token: string): Promise<UserInfoClaims> => {
    try {
      return (await verifier.verify(token)).claims;
    } catch (err) {
      if (
        config.enforce ||
        !(err instanceof AuthenticationError) ||
        err.code !== ACCESS_TOKEN_ERROR.invalidAudience ||
        !isJwtFormat(token)
      ) {
        throw err;
      }

      const { aud, azp } = readAudience(token);
      if (aud.length === 0) throw err;

      const { claims } = await legacyVerifier(aud).verify(token);
      console.warn(
        `[Auth] Accepted a token this API refuses in enforce mode (aud=${aud.join(",")} azp=${azp ?? "none"})`,
      );
      return claims;
    }
  };

  return { verify };
};

type SynapseTokenVerifier = ReturnType<typeof createSynapseTokenVerifier>;

/**
 * Userinfo cache: a token's claims are reused for at most 30 seconds, so a
 * token the identity provider stops honoring stops resolving quickly
 */
const authQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("1m"),
    },
  },
});

let instance: SynapseTokenVerifier | undefined;

/** The verifier for this deployment's identity provider and audiences */
const getSynapseTokenVerifier = (): SynapseTokenVerifier => {
  instance ??= createSynapseTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    audiences: authAudiences,
    enforce: enforceAuthAudience,
    queryClient: authQueryClient,
  });
  return instance;
};

export { createSynapseTokenVerifier, getSynapseTokenVerifier };
