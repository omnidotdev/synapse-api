import { resolveAccessToken } from "@omnidotdev/providers/auth";
import { Elysia } from "elysia";

import {
  AUTH_BASE_URL,
  BILLING_BASE_URL,
  BILLING_SERVICE_API_KEY,
} from "lib/config/env.config";
import { dbPool } from "lib/db";
import { upsertActiveUser } from "lib/users/activeUser";

import type { SelectUser } from "lib/db/schema";

/**
 * Resolve the user from a Bearer token (JWT or opaque).
 *
 * The token is checked against the IDP's userinfo endpoint (a JWT is also
 * verified against the JWKS first), so a revoked, banned, or deleted
 * account's token is refused rather than trusted until it expires. Returns
 * null when unauthenticated or when the account has been deleted
 */
export const resolveUserFromBearer = async (
  authorization: string | null,
): Promise<SelectUser | null> => {
  const token = authorization?.split("Bearer ")[1];

  if (!token || !AUTH_BASE_URL) return null;

  const claims = await resolveAccessToken(token, {
    authBaseUrl: AUTH_BASE_URL,
    userinfoUrl: `${AUTH_BASE_URL}/oauth2/userinfo`,
  });

  if (!claims?.sub) return null;

  return upsertActiveUser(dbPool, { identityProviderId: claims.sub });
};

type AetherMeter = {
  id: string;
  appId: string;
  meterKey: string;
  value: number;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
};

type AetherMetersResponse = {
  billingAccountId: string;
  meters: AetherMeter[];
};

const aetherHeaders = () => ({
  "x-service-api-key": BILLING_SERVICE_API_KEY!,
});

/**
 * User-facing usage and credit endpoints.
 * Authenticates via JWT and proxies to Aether with service API key
 */
const usageRoute = new Elysia()
  .get("/usage/me", async ({ headers, set }) => {
    if (!BILLING_BASE_URL || !BILLING_SERVICE_API_KEY) {
      set.status = 503;
      return { error: "billing not configured" };
    }

    const user = await resolveUserFromBearer(
      headers.authorization ?? null,
    ).catch(() => null);

    if (!user) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    const response = await fetch(
      `${BILLING_BASE_URL}/usage/synapse/user/${user.identityProviderId}`,
      { headers: aetherHeaders() },
    );

    if (!response.ok) {
      set.status = 502;
      return { error: "failed to fetch usage" };
    }

    const data: AetherMetersResponse = await response.json();

    return {
      userId: user.identityProviderId,
      meters: data.meters,
    };
  })
  .get("/credits/me/balance", async ({ headers, set }) => {
    if (!BILLING_BASE_URL || !BILLING_SERVICE_API_KEY) {
      set.status = 503;
      return { error: "billing not configured" };
    }

    const user = await resolveUserFromBearer(
      headers.authorization ?? null,
    ).catch(() => null);

    if (!user) {
      set.status = 401;
      return { error: "unauthorized" };
    }

    const response = await fetch(
      `${BILLING_BASE_URL}/credits/synapse/user/${user.identityProviderId}/balance`,
      { headers: aetherHeaders() },
    );

    if (!response.ok) {
      set.status = 502;
      return { error: "failed to fetch balance" };
    }

    return response.json();
  });

export default usageRoute;
