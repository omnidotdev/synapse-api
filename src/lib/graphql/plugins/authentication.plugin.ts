import { useGenericAuth } from "@envelop/generic-auth";
import { resolveAccessToken } from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import { GraphQLError } from "graphql";
import ms from "ms";

import { fetchWithOutageGrace } from "lib/auth/userInfoOutage";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { encrypt } from "lib/crypto";
import { providerKeyTable } from "lib/db/schema";
import { logSafeError } from "lib/logging/logSafeError";
import { upsertActiveUser } from "lib/users/activeUser";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { SelectUser } from "lib/db/schema";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

class AuthenticationError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "AuthenticationError";
    this.code = code;
  }
}

/** Thrown for a token whose account has been deleted */
class DeletedAccountError extends Error {}

/**
 * Every token (JWT or opaque) is checked against the IDP's userinfo endpoint
 * (a JWT is also verified against the JWKS), so a token the IDP no longer
 * honors stops resolving. The claims are cached per token for 30 seconds;
 * deleted accounts are refused on every request by the tombstone check
 * regardless of the cache
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: ms("30s"),
      gcTime: ms("1m"),
    },
  },
});

/** The 401 a deleted account's token gets, whatever the operation */
const deletedAccountError = () =>
  new GraphQLError("Unauthorized", {
    extensions: { code: "UNAUTHENTICATED", http: { status: 401 } },
  });

/**
 * Validate user session and resolve user if successful.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const resolveUser: ResolveUserFn<SelectUser, GraphQLContext> = async (ctx) => {
  try {
    const accessToken = ctx.request.headers
      .get("authorization")
      ?.split("Bearer ")[1];

    if (!accessToken) {
      if (process.env.PROTECT_ROUTES === "false") return null;

      throw new AuthenticationError(
        "Invalid or missing access token",
        "MISSING_TOKEN",
      );
    }

    // Resolve token (JWT or opaque) into user claims via providers
    // fetchQuery honors staleTime (ensureQueryData would serve the cached
    // claims until garbage collection)
    const claims = await fetchWithOutageGrace(queryClient, {
      queryKey: ["UserInfo", { accessToken }],
      queryFn: () =>
        resolveAccessToken(accessToken, {
          authBaseUrl: AUTH_BASE_URL!,
          userinfoUrl: `${AUTH_BASE_URL}/oauth2/userinfo`,
        }),
    });

    if (!claims) {
      if (process.env.PROTECT_ROUTES === "false") return null;

      throw new AuthenticationError(
        "Invalid access token or request failed",
        "INVALID_CLAIMS",
      );
    }

    const user = await upsertActiveUser(ctx.db, {
      identityProviderId: claims.sub,
      email: claims.email ?? "",
      name: claims.name ?? "",
    });

    // A deleted account's token is refused outright, never re-saved
    if (!user) throw new DeletedAccountError();

    // Ensure every user has omni_credits provisioned by default.
    // Uses empty sentinel, no real key needed, Synapse manages routing.
    await ctx.db
      .insert(providerKeyTable)
      .values({
        userId: user.id,
        provider: "omni_credits",
        encryptedKey: encrypt(""),
        keyHint: "",
      })
      .onConflictDoNothing();

    return user;
  } catch (err) {
    if (err instanceof DeletedAccountError) {
      console.warn(
        "[Auth] DELETED_ACCOUNT: token for a deleted account refused",
      );
      throw deletedAccountError();
    }

    if (err instanceof AuthenticationError) {
      console.error(`[Auth] ${err.code}: ${err.message}`);
    } else {
      console.error("[Auth] Unexpected error:", logSafeError(err));
    }

    return null;
  }
};

/**
 * Create authentication plugin.
 * Factory function to ensure mode is evaluated at runtime, not module load time.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const createAuthenticationPlugin = () =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: resolveUser,
    mode:
      process.env.PROTECT_ROUTES === "false" ? "resolve-only" : "protect-all",
  });

export default createAuthenticationPlugin;
