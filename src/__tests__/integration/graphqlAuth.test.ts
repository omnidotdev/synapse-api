import { afterEach, describe, expect, test } from "bun:test";

import {
  createAuthQueryClient,
  resolveAccessTokenMode,
} from "@omnidotdev/providers/auth";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createUserTokenVerifier } from "lib/auth/userToken";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { resolveUserFromBearer } from "lib/routes/usage";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER,
} from "test/setup/mswServer";
import { makeYogaServer } from "test/util/server";

import type { AccessTokenVerifier } from "@omnidotdev/providers/auth";

afterEach(() => {
  mswServer.resetHandlers();
});

describe("GraphQL auth via useAuth", () => {
  test("throws error if user is not authenticated", async () => {
    const yoga = makeYogaServer();

    const query = /* GraphQL */ `
      {
        observer {
          id
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    expect(res.status).toBe(401);

    const json = await res.json();

    expect(json.errors).toBeDefined();
    expect(json.errors[0].message).toBe("Unauthorized field or type");
  });

  test("inserts or updates user on first authenticated request", async () => {
    const yoga = makeYogaServer({
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });

    const query = /* GraphQL */ `
      {
        observer {
          id
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    const json = await res.json();

    expect(json.errors).toBeUndefined();
  });

  test("generated table reads are not in the schema", async () => {
    const yoga = makeYogaServer({
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });

    // These were readable by any signed-in caller across all users before
    for (const field of [
      "users { totalCount }",
      "usageEvents { totalCount }",
      "userPreferences { totalCount }",
      'apiKeyByKeyHash(keyHash: "x") { id }',
      'node(id: "x") { id }',
    ]) {
      const res = await yoga.fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `{ ${field} }` }),
      });
      const json = await res.json();

      expect(json.data).toBeUndefined();
      expect(json.errors?.[0]?.message).toContain("Cannot query field");
    }
  });
});

/** synapse-app's Gatekeeper client, whose opaque tokens this API accepts */
const SYNAPSE_APP_CLIENT_ID = "a5edd8569ea6e424a9ceb69a7d54526d";

/**
 * The user token verifier as the API builds it, with synapse-app's client id,
 * the given mode, a fresh userinfo cache and a logger that records the
 * warnings for tokens accepted only because of `log` mode
 */
const makeVerifier = (mode: "log" | "enforce") => {
  const warnings: string[] = [];
  const verifier = createUserTokenVerifier({
    mode,
    clientIds: SYNAPSE_APP_CLIENT_ID,
    queryClient: createAuthQueryClient(),
    logger: { info: () => {}, warn: (message) => warnings.push(message) },
  });

  return { verifier, warnings };
};

/** Ask GraphQL who the caller is, through the given verifier */
const whoAmI = (token: string, verifier?: AccessTokenVerifier) =>
  makeYogaServer({
    headers: { authorization: `Bearer ${token}` },
    verifier,
  }).fetch("http://test/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "{ observer { id } }" }),
  });

/** Fake userinfo that names each opaque token's client and counts its calls */
const userinfoWithClients = (clients: Record<string, string> = {}) => {
  const counter = { calls: 0 };
  mswServer.use(
    http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, ({ request }) => {
      counter.calls++;
      const token = (request.headers.get("authorization") ?? "").slice(7);
      return HttpResponse.json({
        sub: TEST_USER.id,
        email: TEST_USER.email,
        name: TEST_USER.name,
        azp: clients[token],
      });
    }),
  );

  return counter;
};

describe("user token audience and client", () => {
  test("accepts this API's JWT and beacon-app's gateway JWT in enforce mode", async () => {
    const { verifier, warnings } = makeVerifier("enforce");
    const beaconToken = await generateTestToken({
      sub: TEST_USER.id,
      aud: [
        "https://gateway.beacon.omni.dev",
        `${AUTH_BASE_URL}/oauth2/userinfo`,
      ],
      azp: "beacon-app",
    });

    for (const token of [TEST_TOKEN, beaconToken]) {
      const res = await whoAmI(token, verifier);
      expect(res.status).toBe(200);
      expect((await res.json()).errors).toBeUndefined();
    }
    expect(warnings).toEqual([]);
  });

  for (const audience of [
    "https://api.keystone.omni.dev",
    "https://mcp.runa.omni.dev/",
  ]) {
    test(`accepts a JWT for ${audience} with a warning in log mode, refuses it in enforce`, async () => {
      const token = await generateTestToken({
        sub: TEST_USER.id,
        aud: [audience, `${AUTH_BASE_URL}/oauth2/userinfo`],
        azp: "another-client",
      });

      const log = makeVerifier("log");
      const accepted = await whoAmI(token, log.verifier);
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).errors).toBeUndefined();
      expect(log.warnings).toHaveLength(1);
      expect(log.warnings[0]).toContain("INVALID_TOKEN_AUDIENCE");
      expect(log.warnings[0]).toContain(audience);

      const userinfo = userinfoWithClients();
      const enforce = makeVerifier("enforce");
      expect((await whoAmI(token, enforce.verifier)).status).toBe(401);
      expect(userinfo.calls).toBe(0);

      // The usage routes use the same check
      await expect(
        resolveUserFromBearer(`Bearer ${token}`, enforce.verifier),
      ).rejects.toThrow();
    });
  }

  test("accepts an opaque token from synapse-app's client in enforce mode", async () => {
    userinfoWithClients({ "opaque-synapse-app": SYNAPSE_APP_CLIENT_ID });
    const { verifier, warnings } = makeVerifier("enforce");

    const res = await whoAmI("opaque-synapse-app", verifier);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("logs an opaque token from another client in log mode, refuses it in enforce", async () => {
    userinfoWithClients({
      "opaque-other-client-log": "another-product-client",
      "opaque-other-client-enforce": "another-product-client",
      "opaque-other-client-usage": "another-product-client",
    });

    const log = makeVerifier("log");
    expect((await whoAmI("opaque-other-client-log", log.verifier)).status).toBe(
      200,
    );
    expect(log.warnings).toHaveLength(1);
    expect(log.warnings[0]).toContain("INVALID_TOKEN_CLIENT");
    expect(log.warnings[0]).toContain("another-product-client");

    const enforce = makeVerifier("enforce");
    expect(
      (await whoAmI("opaque-other-client-enforce", enforce.verifier)).status,
    ).toBe(401);
    await expect(
      resolveUserFromBearer(
        "Bearer opaque-other-client-usage",
        enforce.verifier,
      ),
    ).rejects.toThrow();
  });

  test("refuses a JWT not signed with EdDSA in log mode without asking userinfo", async () => {
    const userinfo = userinfoWithClients();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/jwks`, () =>
        HttpResponse.json({
          keys: [{ ...jwk, kid: "rsa-key", alg: "RS256", use: "sig" }],
        }),
      ),
    );
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      sub: TEST_USER.id,
      aud: ["https://api.synapse.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
      scope: "openid profile email",
    })
      .setProtectedHeader({ alg: "RS256", kid: "rsa-key" })
      .setIssuer(AUTH_BASE_URL)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);
    const { verifier } = makeVerifier("log");

    expect((await whoAmI(token, verifier)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("refuses an ID token in enforce mode without asking userinfo", async () => {
    const userinfo = userinfoWithClients();
    const idToken = await generateTestToken({
      sub: TEST_USER.id,
      aud: SYNAPSE_APP_CLIENT_ID,
      scope: undefined,
    });
    const { verifier } = makeVerifier("enforce");

    expect((await whoAmI(idToken, verifier)).status).toBe(401);
    expect(userinfo.calls).toBe(0);
  });

  test("runs in log mode when AUTH_AUDIENCE_MODE is unset", async () => {
    expect(process.env.AUTH_AUDIENCE_MODE).toBeUndefined();
    expect(resolveAccessTokenMode(undefined)).toBe("log");

    // The plugin as the API builds it accepts another API's JWT
    const token = await generateTestToken({
      sub: TEST_USER.id,
      aud: ["https://api.keystone.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    });
    const res = await whoAmI(token);

    expect(res.status).toBe(200);
    expect((await res.json()).errors).toBeUndefined();
  });

  test("a userinfo outage leaves the caller signed out, not a server error", async () => {
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "unavailable" }, { status: 503 }),
      ),
    );
    const { verifier } = makeVerifier("enforce");

    expect((await whoAmI("opaque-during-outage", verifier)).status).toBe(401);
    await expect(
      resolveUserFromBearer("Bearer opaque-during-outage", verifier),
    ).rejects.toThrow();
  });
});
