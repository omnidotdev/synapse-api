import {
  createAccessTokenVerifier,
  resolveAccessTokenMode,
} from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import ms from "ms";

import {
  AUTH_AUDIENCE_MODE,
  AUTH_BASE_URL,
  AUTH_CLIENT_IDS,
  authAudiences,
} from "lib/config/env.config";

import type {
  AccessTokenVerifier,
  AccessTokenVerifierConfig,
} from "@omnidotdev/providers/auth";

/**
 * Gatekeeper access token check for the user-facing routes (GraphQL,
 * `/usage/me`, `/credits/me/balance`).
 *
 * A JWT access token must name one of `AUTH_AUDIENCE` (this API's own, plus
 * Beacon's gateway, because beacon-app manages a member's provider keys here
 * with its own session token) and carry a `scope`, so an ID token is refused.
 * An opaque access token (synapse-app's sessions) must come from one of
 * `AUTH_CLIENT_IDS` when that is set. In `log` mode (the default while
 * `AUTH_AUDIENCE_MODE` is unset) a token refused only by that policy is still
 * accepted and logged once per audience and client.
 *
 * The `x-omni-user-token` header products send with AI requests is read by
 * the gateway, not here, and only to look up the "Help improve Omni's AI"
 * choice: it never authenticates a call to this API
 */

/** Rollout mode, resolved once so an unset value warns once */
const accessTokenMode = resolveAccessTokenMode(AUTH_AUDIENCE_MODE);

/**
 * Userinfo cache: a token's claims are reused for at most 30 seconds, so a
 * token the identity provider stops honoring stops resolving quickly. They are
 * kept 5 minutes after their last fetch, the verifier's grace for riding out an
 * identity provider outage
 */
const authQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("5m"),
    },
  },
});

/**
 * Create the user token verifier from env
 * @param overrides - Verifier config overrides (tests)
 */
const createUserTokenVerifier = (
  overrides: Partial<AccessTokenVerifierConfig> = {},
): AccessTokenVerifier =>
  createAccessTokenVerifier({
    authBaseUrl: AUTH_BASE_URL,
    audience: authAudiences,
    clientIds: AUTH_CLIENT_IDS,
    mode: accessTokenMode,
    queryClient: authQueryClient,
    ...overrides,
  });

/** The user token verifier for this deployment */
const userTokenVerifier = createUserTokenVerifier();

export { createUserTokenVerifier, userTokenVerifier };
