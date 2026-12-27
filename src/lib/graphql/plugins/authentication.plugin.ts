import { useGenericAuth } from "@envelop/generic-auth";
import { AuthenticationError as TokenError } from "@omnidotdev/providers/auth";
import { GraphQLError } from "graphql";

import { userTokenVerifier } from "lib/auth/userToken";
import { encrypt } from "lib/crypto";
import { providerKeyTable } from "lib/db/schema";
import describeError from "lib/logging/describeError";
import { upsertActiveUser } from "lib/users/activeUser";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { AccessTokenVerifier } from "@omnidotdev/providers/auth";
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

/** The 401 a deleted account's token gets, whatever the operation */
const deletedAccountError = () =>
  new GraphQLError("Unauthorized", {
    extensions: { code: "UNAUTHENTICATED", http: { status: 401 } },
  });

/**
 * Validate user session and resolve user if successful.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const createResolveUser =
  (verifier: AccessTokenVerifier): ResolveUserFn<SelectUser, GraphQLContext> =>
  async (ctx) => {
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

      // Every token (JWT or opaque) is checked against the IDP's userinfo
      // endpoint, so a token the IDP no longer honors stops resolving within
      // 30 seconds; a JWT must also carry a valid signature and an audience
      // this API accepts (see lib/auth/userToken). Deleted accounts are
      // refused on every request by the tombstone check regardless of the cache
      const { claims } = await verifier.verify(accessToken);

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

      if (err instanceof AuthenticationError || err instanceof TokenError) {
        console.error(`[Auth] ${err.code}: ${err.message}`);
      } else {
        console.error("[Auth] Unexpected error:", describeError(err));
      }

      return null;
    }
  };

/**
 * Create authentication plugin.
 * Factory function to ensure mode is evaluated at runtime, not module load time.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const createAuthenticationPlugin = (
  verifier: AccessTokenVerifier = userTokenVerifier,
) =>
  useGenericAuth({
    contextFieldName: "observer",
    resolveUserFn: createResolveUser(verifier),
    mode:
      process.env.PROTECT_ROUTES === "false" ? "resolve-only" : "protect-all",
  });

export default createAuthenticationPlugin;
