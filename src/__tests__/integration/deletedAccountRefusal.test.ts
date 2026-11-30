import { randomBytes } from "node:crypto";

// ENCRYPTION_KEY must be set before importing crypto module
process.env.ENCRYPTION_KEY ??= randomBytes(32).toString("base64");

import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { providerKeyTable, userTable } from "lib/db/schema";
import { generateApiKey } from "lib/crypto";
import { handleUserDeleted } from "lib/idp/webhooks";
import provisionKeyRoute from "lib/routes/provisionKey";
import resolveKeyRoute from "lib/routes/resolveKey";
import resolveProviderKeysRoute from "lib/routes/resolveProviderKeys";
import { resolveUserFromBearer } from "lib/routes/usage";
import { upsertActiveUser } from "lib/users/activeUser";
import { apiKeyFactory, providerKeyFactory, userFactory } from "test/factories";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER,
} from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";
import { makeYogaServer } from "test/util/server";

const ctx = setupTestContext();

const OBSERVER_QUERY = JSON.stringify({ query: "{ observer { id } }" });

const askAsTestUser = (token = TEST_TOKEN) =>
  makeYogaServer({ headers: { authorization: `Bearer ${token}` } }).fetch(
    "http://test/graphql",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: OBSERVER_QUERY,
    },
  );

const userRow = async (identityProviderId: string) =>
  (
    await ctx.db
      .select()
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
  )[0];

describe("deleted accounts", () => {
  test("a still-valid token for a deleted account gets 401 and re-saves nothing", async () => {
    // The account existed and was used
    expect((await askAsTestUser()).status).toBe(200);
    expect((await userRow(TEST_USER.id))?.email).toBe(TEST_USER.email);

    await handleUserDeleted({ eventType: "user.deleted", userId: TEST_USER.id });

    // The IDP still vouches for the token (e.g. a cached or unexpired JWT)
    const res = await askAsTestUser();
    expect(res.status).toBe(401);
    expect((await res.json()).errors?.[0]?.message).toBe("Unauthorized");

    const row = await userRow(TEST_USER.id);
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.email).toBeNull();
    expect(row?.name).toBeNull();
    // No default credits provider re-created for the tombstone
    const providerKeys = await ctx.db
      .select()
      .from(providerKeyTable)
      .where(eq(providerKeyTable.userId, row?.id as string));
    expect(providerKeys).toEqual([]);
  });

  test("a JWT that verifies offline is still refused once the IDP rejects it", async () => {
    const token = await generateTestToken({
      sub: TEST_USER.id,
      jti: crypto.randomUUID(),
    });
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "invalid_token" }, { status: 401 }),
      ),
    );

    // A valid signature alone does not authenticate: userinfo is consulted
    expect((await askAsTestUser(token)).status).toBe(401);
    expect(await userRow(TEST_USER.id)).toBeUndefined();
  });

  test("upsertActiveUser refreshes active accounts and leaves tombstones alone", async () => {
    const active = await userFactory.create(ctx.db);
    const refreshed = await upsertActiveUser(ctx.db, {
      identityProviderId: active.identityProviderId,
      name: "New Name",
    });
    expect(refreshed?.name).toBe("New Name");

    const deleted = await userFactory.create(ctx.db, {
      email: null,
      name: null,
      deletedAt: new Date().toISOString(),
    });
    expect(
      await upsertActiveUser(ctx.db, {
        identityProviderId: deleted.identityProviderId,
        email: "back@example.com",
        name: "Back Again",
      }),
    ).toBeNull();
    const after = await userRow(deleted.identityProviderId);
    expect(after?.email).toBeNull();
    expect(after?.name).toBeNull();
    expect(after?.updatedAt).toBe(deleted.updatedAt);
  });

  test("a product cannot provision a key for a deleted account", async () => {
    const deleted = await userFactory.create(ctx.db, {
      email: null,
      name: null,
      deletedAt: new Date().toISOString(),
    });
    const app = new Elysia().use(provisionKeyRoute);

    const res = await app.handle(
      new Request("http://test/internal/provision-managed-key", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": "test-gateway-secret",
        },
        body: JSON.stringify({
          identityProviderId: deleted.identityProviderId,
          email: "back@example.com",
        }),
      }),
    );

    expect(res.status).toBe(410);
    expect((await userRow(deleted.identityProviderId))?.email).toBeNull();
  });

  test("an account Synapse never saw is tombstoned and cannot be created later", async () => {
    const neverSeen = crypto.randomUUID();
    await handleUserDeleted({ eventType: "user.deleted", userId: neverSeen });

    const row = await userRow(neverSeen);
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.email).toBeNull();

    const app = new Elysia().use(provisionKeyRoute);
    const res = await app.handle(
      new Request("http://test/internal/provision-managed-key", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": "test-gateway-secret",
        },
        body: JSON.stringify({
          identityProviderId: neverSeen,
          email: "new@example.com",
          name: "New",
        }),
      }),
    );
    expect(res.status).toBe(410);
    expect((await userRow(neverSeen))?.email).toBeNull();
  });

  test("the usage routes' token check refuses a deleted account", async () => {
    // A live account resolves (userinfo vouches for the token)
    const live = await resolveUserFromBearer(`Bearer ${TEST_TOKEN}`);
    expect(live?.identityProviderId).toBe(TEST_USER.id);

    await handleUserDeleted({ eventType: "user.deleted", userId: TEST_USER.id });

    // The same, still-valid token now resolves to nobody (the route answers 401)
    expect(await resolveUserFromBearer(`Bearer ${TEST_TOKEN}`)).toBeNull();
    expect((await userRow(TEST_USER.id))?.email).toBeNull();
  });

  test("the usage routes' token check consults the IDP, not just the signature", async () => {
    const token = await generateTestToken({
      sub: TEST_USER.id,
      jti: crypto.randomUUID(),
    });
    mswServer.use(
      http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () =>
        HttpResponse.json({ error: "invalid_token" }, { status: 401 }),
      ),
    );
    await expect(resolveUserFromBearer(`Bearer ${token}`)).rejects.toThrow();
  });

  test("key and provider-key resolution treat a tombstone as unknown", async () => {
    const user = await userFactory.create(ctx.db);
    const { raw, hash, hint } = generateApiKey();
    await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      keyHash: hash,
      keyHint: hint,
    });
    await providerKeyFactory.create(ctx.db, { userId: user.id });
    // Tombstone without the erase, as if a key survived it
    await ctx.db
      .update(userTable)
      .set({ deletedAt: new Date().toISOString(), email: null, name: null })
      .where(eq(userTable.id, user.id));

    const gateway = { "content-type": "application/json", "x-gateway-secret": "test-gateway-secret" };
    const keyRes = await new Elysia().use(resolveKeyRoute).handle(
      new Request("http://test/internal/resolve-key", {
        method: "POST",
        headers: gateway,
        body: JSON.stringify({ key: raw }),
      }),
    );
    expect(keyRes.status).toBe(404);

    const providerRes = await new Elysia().use(resolveProviderKeysRoute).handle(
      new Request("http://test/internal/resolve-provider-keys", {
        method: "POST",
        headers: gateway,
        body: JSON.stringify({ identityProviderId: user.identityProviderId }),
      }),
    );
    expect((await providerRes.json()).providerKeys).toEqual([]);
  });
});
