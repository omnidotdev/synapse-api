import { beforeEach, describe, expect, test } from "bun:test";

import { inArray } from "drizzle-orm";

import { createAccountExportRoutes } from "lib/accountExport/route";
import { encrypt, generateApiKey } from "lib/crypto";
import {
  apiKeyProviderTable,
  apiKeyTable,
  providerKeyTable,
  usageEventTable,
  userPreferenceTable,
  workspaceTable,
} from "lib/db/schema";
import { userFactory } from "test/factories";
import { TEST_TOKEN, TEST_USER_ID } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const ctx = setupTestContext();

// the shared reset truncates tables hanging off `user`; workspaces do not
beforeEach(async () => {
  await ctx.db
    .delete(workspaceTable)
    .where(inArray(workspaceTable.organizationId, [PERSONAL_ORG, OTHER_ORG]));
});

const SERVICE_KEY = "test-account-export-key-0123456789abcdef";

const USER_ID = TEST_USER_ID;
const PERSONAL_ORG = crypto.randomUUID();
const TEAM_ORG = crypto.randomUUID();
const OTHER_ORG = crypto.randomUUID();

/** Call the route as Gatekeeper (or with the given authorization) */
const call = async (
  opts: {
    userId?: string;
    query?: string;
    authorization?: string | null;
    serviceKey?: string | undefined;
  } = {},
) => {
  const {
    userId = USER_ID,
    query = `?personalWorkspaceId=${PERSONAL_ORG}`,
    authorization = `Bearer ${SERVICE_KEY}`,
  } = opts;
  // an explicit undefined means the key is unset
  const serviceKey = "serviceKey" in opts ? opts.serviceKey : SERVICE_KEY;
  const app = createAccountExportRoutes({
    db: ctx.db,
    serviceKey: () => serviceKey,
  });
  const headers = new Headers();
  if (authorization !== null) headers.set("authorization", authorization);
  return app.handle(
    new Request(`http://localhost/account-export/${userId}${query}`, {
      headers,
    }),
  );
};

const RAW_PROVIDER_KEY = "sk-ant-exportTestProviderSecretQxZw";

const usageRow = (
  userId: string,
  apiKeyId: string,
  model: string,
  createdAt = "2026-11-01T12:00:00.000Z",
) => ({
  userId,
  apiKeyId,
  provider: "anthropic",
  model,
  inputTokens: 10,
  outputTokens: 5,
  costCents: 1.25,
  mode: "managed",
  createdAt,
});

/** The person with personal, personal-workspace, team and foreign data */
const seed = async () => {
  const me = await userFactory.create(ctx.db, {
    identityProviderId: USER_ID,
    email: "me@example.com",
    name: "Me",
    avatarUrl: "https://cdn.example.com/avatar.png?X-Amz-Signature=leak",
  });
  const other = await userFactory.create(ctx.db, {
    email: "other@example.com",
    name: "Other",
  });

  await ctx.db.insert(userPreferenceTable).values({
    userId: me.id,
    defaultProvider: "anthropic",
    notifyKeyExpiry: false,
  });

  const [providerKey] = await ctx.db
    .insert(providerKeyTable)
    .values({
      userId: me.id,
      provider: "anthropic",
      encryptedKey: encrypt(RAW_PROVIDER_KEY),
      keyHint: "hintQxZw",
      modelPreference: "claude-opus",
    })
    .returning();

  const [workspace] = await ctx.db
    .insert(workspaceTable)
    .values({
      organizationId: PERSONAL_ORG,
      name: "My project",
      slug: "my-project",
    })
    .returning();
  await ctx.db.insert(workspaceTable).values({
    organizationId: OTHER_ORG,
    name: "Foreign project",
    slug: "foreign-project",
  });

  const keys = {
    legacy: generateApiKey(),
    personalOrg: generateApiKey(),
    scoped: generateApiKey(),
    team: generateApiKey(),
    foreign: generateApiKey(),
  };
  const insertKey = async (
    name: string,
    key: ReturnType<typeof generateApiKey>,
    values: Partial<typeof apiKeyTable.$inferInsert>,
  ) => {
    const [row] = await ctx.db
      .insert(apiKeyTable)
      .values({
        userId: me.id,
        keyHash: key.hash,
        keyHint: key.hint,
        name,
        ...values,
      })
      .returning();
    if (!row) throw new Error("key not inserted");
    return row;
  };

  const legacy = await insertKey("legacy-key", keys.legacy, {});
  const personalOrg = await insertKey("personal-key", keys.personalOrg, {
    organizationId: PERSONAL_ORG,
    lastUsedAt: "2026-11-02T00:00:00.000Z",
  });
  const scoped = await insertKey("scoped-key", keys.scoped, {
    workspaceId: workspace?.id,
  });
  const team = await insertKey("team-key", keys.team, {
    organizationId: TEAM_ORG,
  });
  const foreign = await insertKey("foreign-key", keys.foreign, {
    userId: other.id,
    organizationId: OTHER_ORG,
  });

  if (providerKey)
    await ctx.db
      .insert(apiKeyProviderTable)
      .values({ apiKeyId: legacy.id, providerKeyId: providerKey.id });

  await ctx.db
    .insert(usageEventTable)
    .values([
      usageRow(me.id, legacy.id, "model-legacy"),
      usageRow(me.id, personalOrg.id, "model-personal"),
      usageRow(me.id, scoped.id, "model-scoped"),
      usageRow(me.id, team.id, "model-team"),
      usageRow(other.id, foreign.id, "model-foreign"),
    ]);

  return { me, keys, legacy, personalOrg, scoped, team, foreign };
};

describe("GET /account-export/:userId auth", () => {
  test("refuses every call with 503 when the key is unset or blank", async () => {
    for (const serviceKey of [undefined, "", "   "]) {
      const res = await call({ serviceKey });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: "Account export is unavailable",
      });
    }
  });

  test("answers 401 to a missing or wrong key", async () => {
    for (const authorization of [
      null,
      "",
      "Bearer",
      `Bearer ${SERVICE_KEY}x`,
      `Basic ${SERVICE_KEY}`,
      SERVICE_KEY,
    ]) {
      const res = await call({ authorization });
      expect(res.status).toBe(401);
    }
  });

  test("refuses a valid user access token and a Synapse API key", async () => {
    const { keys } = await seed();
    for (const token of [TEST_TOKEN, keys.legacy.raw]) {
      const res = await call({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(401);
    }
  });

  test("answers 400 to ids that are not UUIDs", async () => {
    expect((await call({ userId: "not-a-uuid" })).status).toBe(400);
    expect((await call({ query: "?personalWorkspaceId=nope" })).status).toBe(
      400,
    );
    expect((await call({ query: "?personalWorkspaceId=" })).status).toBe(400);
    expect(
      (
        await call({
          query: `?personalWorkspaceId=${PERSONAL_ORG}&personalWorkspaceId=${OTHER_ORG}`,
        })
      ).status,
    ).toBe(400);
  });

  test("answers a generic 500 when the database cannot be read", async () => {
    const failing = {
      select: () => {
        throw new Error("connect ECONNREFUSED 10.0.0.1:5432 secret-host");
      },
    } as unknown as typeof ctx.db;
    const app = createAccountExportRoutes({
      db: failing,
      serviceKey: () => SERVICE_KEY,
    });

    const res = await app.handle(
      new Request(`http://localhost/account-export/${USER_ID}`, {
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
      }),
    );

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: "Account export failed, try again later",
    });
    expect(text).not.toContain("secret-host");
  });
});

describe("GET /account-export/:userId document", () => {
  test("streams the person's data and their personal workspace's content", async () => {
    const { legacy, personalOrg, scoped } = await seed();

    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-length")).toBeNull();

    const doc = await res.json();
    expect(doc.product).toBe("Synapse");
    expect(new Date(doc.exportedAt).toISOString()).toBe(doc.exportedAt);

    expect(doc.user.id).toBe(USER_ID);
    expect(doc.user.account).toMatchObject({
      email: "me@example.com",
      name: "Me",
      plan: "free",
      deletedAt: null,
    });
    expect(doc.user.account.createdAt).toMatch(/Z$/);
    expect(doc.user.preferences).toMatchObject({
      defaultProvider: "anthropic",
      notifyUsageThreshold: true,
      notifyKeyExpiry: false,
    });
    expect(doc.user.providerKeys).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        modelPreference: "claude-opus",
      }),
    ]);

    // the key billed to the person; workspace keys are under workspace
    expect(doc.user.apiKeys).toEqual([
      expect.objectContaining({
        id: legacy.id,
        name: "legacy-key",
        hint: legacy.keyHint,
        providerKeys: ["anthropic"],
      }),
    ]);
    expect(doc.user.usage).toEqual([
      {
        apiKeyId: legacy.id,
        workspaceId: null,
        provider: "anthropic",
        model: "model-legacy",
        modality: "completion",
        mode: "managed",
        inputTokens: 10,
        outputTokens: 5,
        costCents: 1.25,
        occurredAt: "2026-11-01T12:00:00.000Z",
      },
    ]);

    const ws = doc.workspace;
    expect(ws.id).toBe(PERSONAL_ORG);
    expect(ws.workspaces).toEqual([
      expect.objectContaining({ name: "My project", slug: "my-project" }),
    ]);
    expect(ws.apiKeys.map((k: { id: string }) => k.id).sort()).toEqual(
      [personalOrg.id, scoped.id].sort(),
    );
    const personalKey = ws.apiKeys.find(
      (k: { id: string }) => k.id === personalOrg.id,
    );
    expect(personalKey.lastUsedAt).toBe("2026-11-02T00:00:00.000Z");
    expect(ws.usage.map((u: { model: string }) => u.model).sort()).toEqual([
      "model-personal",
      "model-scoped",
    ]);

    expect(doc.notIncluded.length).toBeGreaterThan(0);
    for (const entry of doc.notIncluded) {
      expect(typeof entry.what).toBe("string");
      expect(typeof entry.how).toBe("string");
    }
  });

  test("never includes team, foreign, or another person's data", async () => {
    const { team, foreign } = await seed();
    const text = await (await call()).text();

    for (const excluded of [
      team.id,
      "team-key",
      "model-team",
      TEAM_ORG,
      foreign.id,
      "foreign-key",
      "model-foreign",
      "Foreign project",
      OTHER_ORG,
      "other@example.com",
    ])
      expect(text).not.toContain(excluded);
  });

  test("never includes a key, hash, provider key or signed URL", async () => {
    const { keys } = await seed();
    const text = await (await call()).text();

    for (const { raw, hash } of Object.values(keys)) {
      expect(text).not.toContain(raw);
      expect(text).not.toContain(hash);
    }
    expect(text).not.toContain(RAW_PROVIDER_KEY);
    expect(text).not.toContain("hintQxZw");
    expect(text).not.toContain("X-Amz-Signature");
    expect(text).not.toContain("cdn.example.com");
    expect(text).not.toMatch(/"(keyHash|encryptedKey|avatarUrl|dedupeKey)"/);
  });

  test("an unknown person with no workspace gets an empty document", async () => {
    const id = crypto.randomUUID();
    const res = await call({ userId: id, query: "" });
    expect(res.status).toBe(200);

    const doc = await res.json();
    expect(doc.user).toEqual({
      id,
      account: null,
      preferences: null,
      providerKeys: [],
      apiKeys: [],
      usage: [],
    });
    expect(doc.workspace).toBeNull();
  });

  test("a workspace Synapse holds nothing for is empty, not missing", async () => {
    const id = crypto.randomUUID();
    const doc = await (
      await call({ query: `?personalWorkspaceId=${id}` })
    ).json();

    expect(doc.workspace).toEqual({
      id,
      workspaces: [],
      apiKeys: [],
      usage: [],
    });
  });

  test("streams every usage event across many pages as valid JSON", async () => {
    const me = await userFactory.create(ctx.db, {
      identityProviderId: USER_ID,
    });
    const key = generateApiKey();
    const [row] = await ctx.db
      .insert(apiKeyTable)
      .values({
        userId: me.id,
        keyHash: key.hash,
        keyHint: key.hint,
        name: "busy-key",
        organizationId: PERSONAL_ORG,
      })
      .returning();
    if (!row) throw new Error("key not inserted");

    // 2,345 events, several sharing a timestamp, so pages split ties
    const start = Date.UTC(2026, 0, 1);
    const events = Array.from({ length: 2345 }, (_, index) =>
      usageRow(
        me.id,
        row.id,
        `model-${index}`,
        new Date(start + Math.floor(index / 3) * 1000).toISOString(),
      ),
    );
    for (let at = 0; at < events.length; at += 1000)
      await ctx.db.insert(usageEventTable).values(events.slice(at, at + 1000));

    const res = await call();
    expect(res.headers.get("content-length")).toBeNull();

    // read the body as the archive builder does, chunk by chunk
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let chunks = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks++;
      text += decoder.decode(value, { stream: true });
    }
    expect(chunks).toBeGreaterThan(1);

    const doc = JSON.parse(text);
    const models = doc.workspace.usage.map((u: { model: string }) => u.model);
    expect(models).toHaveLength(2345);
    expect(new Set(models).size).toBe(2345);
    const times = doc.workspace.usage.map(
      (u: { occurredAt: string }) => u.occurredAt,
    );
    expect(times).toEqual([...times].sort());
  });
});
