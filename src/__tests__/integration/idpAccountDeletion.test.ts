import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";

import { AUTH_WEBHOOK_SECRET, GATEWAY_URL } from "lib/config/env.config";
import {
  apiKeyProviderTable,
  apiKeyTable,
  providerKeyTable,
  usageEventTable,
  userPreferenceTable,
  userTable,
  workspaceTable,
} from "lib/db/schema";
import idpWebhook, {
  handleOrganizationDeleted,
  handleUserDeleted,
} from "lib/idp/webhooks";
import {
  apiKeyFactory,
  providerKeyFactory,
  userFactory,
  workspaceFactory,
} from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { DbClient } from "test/factories";

const ctx = setupTestContext();

/** Swallow gateway evictions (fire-and-forget) and record the hashes */
const captureEvictions = () => {
  const hashes: string[] = [];
  mswServer.use(
    http.post(`${GATEWAY_URL}/internal/invalidate-key`, async ({ request }) => {
      hashes.push(((await request.json()) as { keyHash: string }).keyHash);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return hashes;
};

const addUsage = async (
  db: DbClient,
  values: { userId: string; apiKeyId: string; workspaceId?: string },
) =>
  db
    .insert(usageEventTable)
    .values({
      ...values,
      provider: "openai",
      model: "gpt-test",
      mode: "byok",
    })
    .returning();

/** Seed a user with one of everything Synapse keeps per person */
const seedPerson = async (db: DbClient) => {
  const user = await userFactory.create(db);
  const key = await apiKeyFactory.create(db, { userId: user.id });
  const providerKey = await providerKeyFactory.create(db, { userId: user.id });
  await db
    .insert(apiKeyProviderTable)
    .values({ apiKeyId: key.id, providerKeyId: providerKey.id });
  await db.insert(userPreferenceTable).values({ userId: user.id });
  await addUsage(db, { userId: user.id, apiKeyId: key.id });
  return { user, key, providerKey };
};

/** Row counts of every table, to prove nothing else was touched */
const tableCounts = async (db: DbClient) => {
  const tables = {
    user: userTable,
    apiKey: apiKeyTable,
    apiKeyProvider: apiKeyProviderTable,
    providerKey: providerKeyTable,
    usageEvent: usageEventTable,
    userPreference: userPreferenceTable,
    workspace: workspaceTable,
  };
  const out: Record<string, number> = {};
  for (const [name, table] of Object.entries(tables)) {
    const [row] = await db.select({ n: count() }).from(table);
    out[name] = row?.n ?? 0;
  }
  return out;
};

const rowsFor = async (db: DbClient, userId: string) => ({
  users: await db.select().from(userTable).where(eq(userTable.id, userId)),
  apiKeys: await db
    .select()
    .from(apiKeyTable)
    .where(eq(apiKeyTable.userId, userId)),
  providerKeys: await db
    .select()
    .from(providerKeyTable)
    .where(eq(providerKeyTable.userId, userId)),
  usage: await db
    .select()
    .from(usageEventTable)
    .where(eq(usageEventTable.userId, userId)),
  preferences: await db
    .select()
    .from(userPreferenceTable)
    .where(eq(userPreferenceTable.userId, userId)),
});

describe("user.deleted", () => {
  test("erases everything kept for the person and evicts their keys", async () => {
    const evicted = captureEvictions();
    const doomed = await seedPerson(ctx.db);
    const bystander = await seedPerson(ctx.db);
    const before = await tableCounts(ctx.db);

    await handleUserDeleted({
      eventType: "user.deleted",
      userId: doomed.user.identityProviderId,
    });

    const { users, ...rest } = await rowsFor(ctx.db, doomed.user.id);
    // Only the tombstone remains: marked deleted, no personal data
    expect(users).toHaveLength(1);
    expect(users[0]?.deletedAt).not.toBeNull();
    expect(users[0]).toMatchObject({ email: null, name: null, avatarUrl: null });
    expect(rest).toEqual({
      apiKeys: [],
      providerKeys: [],
      usage: [],
      preferences: [],
    });

    // Exactly one row per table went, all the doomed person's
    const after = await tableCounts(ctx.db);
    expect(after).toEqual({
      ...before,
      apiKey: before.apiKey - 1,
      apiKeyProvider: before.apiKeyProvider - 1,
      providerKey: before.providerKey - 1,
      usageEvent: before.usageEvent - 1,
      userPreference: before.userPreference - 1,
    });
    const kept = await rowsFor(ctx.db, bystander.user.id);
    expect(kept.users).toHaveLength(1);
    expect(kept.apiKeys[0]?.revokedAt).toBeNull();

    const deadline = Date.now() + 2_000;
    while (evicted.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(evicted).toEqual([doomed.key.keyHash]);
  });

  test("a redelivery of an already-processed deletion is a no-op", async () => {
    captureEvictions();
    const doomed = await seedPerson(ctx.db);
    await seedPerson(ctx.db);
    const payload = {
      eventType: "user.deleted" as const,
      userId: doomed.user.identityProviderId,
    };

    await handleUserDeleted(payload);
    const afterFirst = await tableCounts(ctx.db);

    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      await handleUserDeleted(payload);
      const receipt = JSON.parse(String(info.mock.calls.at(-1)?.[0]));
      expect(receipt).toMatchObject({
        type: "idp_webhook_processed",
        event: "user.deleted",
        userId: doomed.user.identityProviderId,
        userFound: true,
        apiKeysRevoked: 0,
        apiKeysDeleted: 0,
        usageEventsDeleted: 0,
        providerKeysDeleted: 0,
        preferencesDeleted: 0,
      });
      expect(JSON.stringify(receipt)).not.toContain("@");
    } finally {
      info.mockRestore();
    }
    expect(await tableCounts(ctx.db)).toEqual(afterFirst);
  });

  test("keeps workspace-billed keys and usage as pseudonymous tombstones", async () => {
    const evicted = captureEvictions();
    const organizationId = crypto.randomUUID();
    const doomed = await seedPerson(ctx.db);
    const workspaceKey = await apiKeyFactory.create(ctx.db, {
      userId: doomed.user.id,
      organizationId,
    });
    const productKey = await apiKeyFactory.create(ctx.db, {
      userId: doomed.user.id,
      appId: "facet",
      billingEntityType: "organization",
      billingEntityId: organizationId,
    });
    const [workspaceUsage] = await addUsage(ctx.db, {
      userId: doomed.user.id,
      apiKeyId: workspaceKey.id,
    });
    await addUsage(ctx.db, {
      userId: doomed.user.id,
      apiKeyId: productKey.id,
    });

    await handleUserDeleted({
      eventType: "user.deleted",
      userId: doomed.user.identityProviderId,
    });

    const rows = await rowsFor(ctx.db, doomed.user.id);
    // The personal key, its usage, provider keys and preferences are gone
    expect(rows.providerKeys).toEqual([]);
    expect(rows.preferences).toEqual([]);
    expect(rows.apiKeys.map((k) => k.id).sort()).toEqual(
      [workspaceKey.id, productKey.id].sort(),
    );
    expect(rows.apiKeys.every((k) => k.revokedAt !== null)).toBe(true);
    expect(rows.usage.map((u) => u.apiKeyId).sort()).toEqual(
      [workspaceKey.id, productKey.id].sort(),
    );
    expect(rows.usage.map((u) => u.id)).toContain(workspaceUsage?.id as string);
    // The user row stays for the foreign keys, with no personal data
    expect(rows.users).toHaveLength(1);
    expect(rows.users[0]).toMatchObject({
      email: null,
      name: null,
      avatarUrl: null,
    });

    const deadline = Date.now() + 2_000;
    while (evicted.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(new Set(evicted)).toEqual(
      new Set([doomed.key.keyHash, workspaceKey.keyHash, productKey.keyHash]),
    );
  });

  test("an unknown user only gains a tombstone, nothing else changes", async () => {
    await seedPerson(ctx.db);
    const before = await tableCounts(ctx.db);
    await handleUserDeleted({
      eventType: "user.deleted",
      userId: crypto.randomUUID(),
    });
    expect(await tableCounts(ctx.db)).toEqual({
      ...before,
      user: before.user + 1,
    });
  });

  test("a failed erase leaves the keys revoked and retries cleanly", async () => {
    captureEvictions();
    const doomed = await seedPerson(ctx.db);
    const payload = {
      eventType: "user.deleted" as const,
      userId: doomed.user.identityProviderId,
    };

    // Make the erase (the second transaction) fail after the tombstone and
    // revoke step has committed
    const { dbPool } = await import("lib/db");
    const original = dbPool.transaction.bind(dbPool);
    let calls = 0;
    const transaction = spyOn(dbPool, "transaction").mockImplementation(((
      ...args: Parameters<typeof dbPool.transaction>
    ) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error("connection lost"));
      return original(...args);
    }) as typeof dbPool.transaction);
    await expect(handleUserDeleted(payload)).rejects.toThrow();
    transaction.mockRestore();

    const [key] = await ctx.db
      .select({ revokedAt: apiKeyTable.revokedAt })
      .from(apiKeyTable)
      .where(eq(apiKeyTable.id, doomed.key.id));
    expect(key?.revokedAt).not.toBeNull();
    // The tombstone committed with the revoke, so tokens are already refused
    const { users } = await rowsFor(ctx.db, doomed.user.id);
    expect(users[0]?.deletedAt).not.toBeNull();
    expect(users[0]?.email).toBeNull();

    // The retry finds nothing left to revoke but still evicts the key
    const evicted = captureEvictions();
    await handleUserDeleted(payload);
    expect((await rowsFor(ctx.db, doomed.user.id)).users[0]?.deletedAt).not.toBeNull();
    const deadline = Date.now() + 2_000;
    while (evicted.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(evicted).toEqual([doomed.key.keyHash]);
  });
});

describe("organization.deleted", () => {
  test("erases the organization's keys, their usage, and its workspaces only", async () => {
    captureEvictions();
    const organizationId = crypto.randomUUID();
    const member = await userFactory.create(ctx.db);
    const resource = await workspaceFactory.create(ctx.db, { organizationId });
    const direct = await apiKeyFactory.create(ctx.db, {
      userId: member.id,
      organizationId,
    });
    const scoped = await apiKeyFactory.create(ctx.db, {
      userId: member.id,
      workspaceId: resource.id,
    });
    const elsewhere = await apiKeyFactory.create(ctx.db, {
      userId: member.id,
      organizationId: crypto.randomUUID(),
    });
    const productKey = await apiKeyFactory.create(ctx.db, {
      userId: member.id,
      appId: "keystone",
      billingEntityType: "organization",
      billingEntityId: organizationId,
    });
    await apiKeyFactory.create(ctx.db, {
      userId: member.id,
      appId: "keystone",
      billingEntityType: "user",
      billingEntityId: organizationId,
    });
    await addUsage(ctx.db, { userId: member.id, apiKeyId: direct.id });
    await addUsage(ctx.db, { userId: member.id, apiKeyId: productKey.id });
    await addUsage(ctx.db, {
      userId: member.id,
      apiKeyId: scoped.id,
      workspaceId: resource.id,
    });
    const [keptUsage] = await addUsage(ctx.db, {
      userId: member.id,
      apiKeyId: elsewhere.id,
    });
    const before = await tableCounts(ctx.db);

    await handleOrganizationDeleted({
      eventType: "organization.deleted",
      organizationId,
      deletedAt: new Date().toISOString(),
    });

    const keys = await ctx.db
      .select({ id: apiKeyTable.id })
      .from(apiKeyTable)
      .where(eq(apiKeyTable.userId, member.id));
    // Only the unrelated workspace key and the user-billed product key remain
    expect(keys).toHaveLength(2);
    expect(keys.map((k) => k.id)).toContain(elsewhere.id);
    expect(keys.map((k) => k.id)).not.toContain(productKey.id);
    expect(
      await ctx.db
        .select({ id: usageEventTable.id })
        .from(usageEventTable)
        .where(eq(usageEventTable.userId, member.id)),
    ).toEqual([{ id: keptUsage?.id as string }]);
    expect(await tableCounts(ctx.db)).toEqual({
      ...before,
      apiKey: before.apiKey - 3,
      usageEvent: before.usageEvent - 3,
      workspace: before.workspace - 1,
    });

    // Redelivery changes nothing further
    const afterFirst = await tableCounts(ctx.db);
    await handleOrganizationDeleted({
      eventType: "organization.deleted",
      organizationId,
      deletedAt: new Date().toISOString(),
    });
    expect(await tableCounts(ctx.db)).toEqual(afterFirst);
  });
});

describe("IDP webhook receiver", () => {
  const post = (body: unknown) => {
    const raw = JSON.stringify(body);
    const signature = createHmac("sha256", AUTH_WEBHOOK_SECRET ?? "")
      .update(raw)
      .digest("hex");
    return idpWebhook.handle(
      new Request("http://localhost/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": signature,
        },
        body: raw,
      }),
    );
  };

  test("routes a signed user.deleted to the erase", async () => {
    captureEvictions();
    const doomed = await seedPerson(ctx.db);

    const res = await post({
      eventType: "user.deleted",
      userId: doomed.user.identityProviderId,
      deletedAt: new Date().toISOString(),
    });

    expect(res.status).toBe(200);
    expect((await rowsFor(ctx.db, doomed.user.id)).users[0]?.deletedAt).not.toBeNull();
  });

  test("answers 500 when the erase fails, so the bus retries", async () => {
    captureEvictions();
    const doomed = await seedPerson(ctx.db);
    // Fail only the erase (the second transaction), after the tombstone step
    const { dbPool } = await import("lib/db");
    const original = dbPool.transaction.bind(dbPool);
    let calls = 0;
    const transaction = spyOn(dbPool, "transaction").mockImplementation(((
      ...args: Parameters<typeof dbPool.transaction>
    ) => {
      calls += 1;
      if (calls === 2) return Promise.reject(new Error("connection lost"));
      return original(...args);
    }) as typeof dbPool.transaction);
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await post({
        eventType: "user.deleted",
        userId: doomed.user.identityProviderId,
      });
      expect(res.status).toBe(500);
    } finally {
      transaction.mockRestore();
      error.mockRestore();
    }
  });

  test("refuses an unparseable body with 400", async () => {
    const raw = "{not json";
    const signature = createHmac("sha256", AUTH_WEBHOOK_SECRET ?? "")
      .update(raw)
      .digest("hex");
    const res = await idpWebhook.handle(
      new Request("http://localhost/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": signature,
        },
        body: raw,
      }),
    );
    expect(res.status).toBe(400);
  });

  test("refuses a malformed id without touching anything", async () => {
    await seedPerson(ctx.db);
    const before = await tableCounts(ctx.db);

    const res = await post({ eventType: "user.deleted", userId: "not-a-uuid" });

    expect(res.status).toBe(400);
    expect(await tableCounts(ctx.db)).toEqual(before);
  });
});
