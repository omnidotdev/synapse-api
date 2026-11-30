import { describe, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  apiKeyTable,
  providerKeyTable,
  usageEventTable,
  userTable,
} from "lib/db/schema";
import {
  createIdpExistenceLookup,
  positivelyMissing,
  reconcileDeletedUsers,
  withinErasureGuard,
} from "lib/idp/reconcile";
import {
  apiKeyFactory,
  providerKeyFactory,
  userFactory,
  workspaceFactory,
} from "test/factories";
import { setupTestContext } from "test/setup/testContext";

import type { ExistenceLookup } from "lib/idp/reconcile";

const ctx = setupTestContext();

/** Lookup that reports the given ids as deleted and everything else found */
const idpWithDeleted =
  (deleted: string[]): ExistenceLookup =>
  async (ids) => ({
    found: ids.filter((id) => !deleted.includes(id)),
    missing: ids.filter((id) => deleted.includes(id)),
  });

const rowOf = async (identityProviderId: string) =>
  (
    await ctx.db
      .select()
      .from(userTable)
      .where(eq(userTable.identityProviderId, identityProviderId))
  )[0];

describe("positivelyMissing", () => {
  const a = crypto.randomUUID();
  const b = crypto.randomUUID();

  test("returns the ids reported missing when every id is accounted for once", () => {
    expect(positivelyMissing([a, b], { found: [a], missing: [b] })).toEqual([b]);
  });

  test("rejects an answer that leaves an id out, repeats one, or adds one", () => {
    expect(positivelyMissing([a, b], { found: [a], missing: [] })).toBeNull();
    expect(positivelyMissing([a], { found: [a], missing: [a] })).toBeNull();
    expect(
      positivelyMissing([a], { found: [], missing: [a, crypto.randomUUID()] }),
    ).toBeNull();
  });
});

describe("reconcileDeletedUsers", () => {
  test("a dry run reports missing accounts and changes nothing", async () => {
    const gone = await userFactory.create(ctx.db);
    await userFactory.create(ctx.db);
    const erase = mock(async (_id: string) => {});

    const result = await reconcileDeletedUsers({
      db: ctx.db,
      lookup: idpWithDeleted([gone.identityProviderId]),
      apply: false,
      erase,
    });

    expect(result.missing).toEqual([gone.identityProviderId]);
    expect(result.erased).toBe(0);
    expect(erase).not.toHaveBeenCalled();
    expect((await rowOf(gone.identityProviderId))?.email).toBe(gone.email);
  });

  test("apply runs the account-deletion handler for missing accounts only", async () => {
    const gone = await userFactory.create(ctx.db);
    const kept = await userFactory.create(ctx.db);

    const result = await reconcileDeletedUsers({
      db: ctx.db,
      lookup: idpWithDeleted([gone.identityProviderId]),
      apply: true,
    });

    expect(result.erased).toBe(1);
    const goneRow = await rowOf(gone.identityProviderId);
    expect(goneRow?.deletedAt).not.toBeNull();
    expect(goneRow?.email).toBeNull();
    const keptRow = await rowOf(kept.identityProviderId);
    expect(keptRow?.deletedAt).toBeNull();
    expect(keptRow?.email).toBe(kept.email);

    // Tombstoned accounts are not asked about again
    const lookup = mock(idpWithDeleted([]));
    const again = await reconcileDeletedUsers({
      db: ctx.db,
      lookup,
      apply: true,
    });
    expect(again.checked).toBe(1);
    expect(lookup.mock.calls[0]?.[0]).toEqual([kept.identityProviderId]);
  });

  test("never acts on a lookup error, timeout, or unaccountable answer", async () => {
    const users = await Promise.all(
      [1, 2, 3].map(() => userFactory.create(ctx.db)),
    );
    const erase = mock(async (_id: string) => {});
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const lookup of [
        async () => {
          throw new Error("timeout");
        },
        // Says everything is missing but omits an id
        async (ids: string[]) => ({ found: [], missing: ids.slice(1) }),
      ] as ExistenceLookup[]) {
        const result = await reconcileDeletedUsers({
          db: ctx.db,
          lookup,
          apply: true,
          erase,
        });
        expect(result.failedBatches).toBe(1);
        expect(result.missing).toEqual([]);
      }
    } finally {
      console.warn = warn;
    }
    expect(erase).not.toHaveBeenCalled();
    for (const user of users) {
      expect((await rowOf(user.identityProviderId))?.deletedAt).toBeNull();
    }
  });

  test("pages through every active account in batches", async () => {
    await Promise.all([1, 2, 3, 4, 5].map(() => userFactory.create(ctx.db)));
    const lookup = mock(idpWithDeleted([]));

    const result = await reconcileDeletedUsers({
      db: ctx.db,
      lookup,
      apply: false,
      batchSize: 2,
    });

    expect(result.checked).toBe(5);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  test("a failed erase is counted and retried next run, the rest proceed", async () => {
    const [first, second] = await Promise.all([
      userFactory.create(ctx.db),
      userFactory.create(ctx.db),
    ]);
    const error = console.error;
    console.error = () => {};
    try {
      const result = await reconcileDeletedUsers({
        db: ctx.db,
        lookup: idpWithDeleted([
          first.identityProviderId,
          second.identityProviderId,
        ]),
        apply: true,
        guard: () => true,
        erase: async (id) => {
          if (id === first.identityProviderId) throw new Error("db down");
        },
      });
      expect(result.failedErasures).toBe(1);
      expect(result.erased).toBe(1);
    } finally {
      console.error = error;
    }
  });
});

describe("reconcile safety and leftovers", () => {
  test("the guard refuses implausible counts and shares", () => {
    expect(withinErasureGuard(1, 9)).toBe(true);
    expect(withinErasureGuard(5, 9)).toBe(false);
    expect(withinErasureGuard(5, 100)).toBe(true);
    expect(withinErasureGuard(11, 1000)).toBe(false);
  });

  test("decides from the full scan and erases nothing when the guard trips", async () => {
    const users = await Promise.all(
      [1, 2, 3, 4, 5].map(() => userFactory.create(ctx.db)),
    );
    const erase = mock(async (_id: string) => {});
    const error = console.error;
    console.error = () => {};
    try {
      // Two of five missing, spread over separate batches: 40% trips the guard
      const result = await reconcileDeletedUsers({
        db: ctx.db,
        lookup: idpWithDeleted([
          users[0]?.identityProviderId as string,
          users[4]?.identityProviderId as string,
        ]),
        apply: true,
        erase,
        batchSize: 2,
      });
      expect(result.guardTripped).toBe(true);
      expect(result.missing).toHaveLength(2);
    } finally {
      console.error = error;
    }
    expect(erase).not.toHaveBeenCalled();
  });

  test("re-runs the deletion for a tombstone that still holds data", async () => {
    const user = await userFactory.create(ctx.db, {
      email: null,
      name: null,
      deletedAt: new Date().toISOString(),
    });
    // A provider key inserted by a request in flight during the erase
    await providerKeyFactory.create(ctx.db, { userId: user.id });
    const clean = await userFactory.create(ctx.db, {
      email: null,
      name: null,
      deletedAt: new Date().toISOString(),
    });

    const dry = await reconcileDeletedUsers({
      db: ctx.db,
      lookup: idpWithDeleted([]),
      apply: false,
    });
    expect(dry.leftovers).toEqual([user.identityProviderId]);
    expect(dry.leftovers).not.toContain(clean.identityProviderId);

    await reconcileDeletedUsers({
      db: ctx.db,
      lookup: idpWithDeleted([]),
      apply: true,
    });
    const remaining = await ctx.db
      .select()
      .from(providerKeyTable)
      .where(eq(providerKeyTable.userId, user.id));
    expect(remaining).toEqual([]);
  });
});

describe("leftover sweep", () => {
  test("never matches a tombstone that only keeps revoked workspace-billed keys", async () => {
    const user = await userFactory.create(ctx.db, {
      email: null,
      name: null,
      deletedAt: new Date().toISOString(),
    });
    const revokedAt = new Date().toISOString();
    const keys = await Promise.all([
      apiKeyFactory.create(ctx.db, {
        userId: user.id,
        organizationId: crypto.randomUUID(),
        revokedAt,
      }),
      apiKeyFactory.create(ctx.db, {
        userId: user.id,
        workspaceId: (
          await workspaceFactory.create(ctx.db, {
            organizationId: crypto.randomUUID(),
          })
        ).id,
        revokedAt,
      }),
      apiKeyFactory.create(ctx.db, {
        userId: user.id,
        appId: "facet",
        billingEntityType: "organization",
        billingEntityId: crypto.randomUUID(),
        revokedAt,
      }),
    ]);
    for (const key of keys) {
      await ctx.db.insert(usageEventTable).values({
        userId: user.id,
        apiKeyId: key.id,
        provider: "openai",
        model: "gpt-test",
        mode: "byok",
      });
    }

    const result = await reconcileDeletedUsers({
      db: ctx.db,
      lookup: idpWithDeleted([]),
      apply: true,
    });

    expect(result.leftovers).toEqual([]);
    const kept = await ctx.db
      .select()
      .from(apiKeyTable)
      .where(eq(apiKeyTable.userId, user.id));
    expect(kept).toHaveLength(3);
  });
});

describe("createIdpExistenceLookup", () => {
  test("posts the ids in the body with the service key", async () => {
    const id = crypto.randomUUID();
    const fetchImpl = mock(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({ found: [], missing: [id] }),
    );
    const lookup = createIdpExistenceLookup({
      authBaseUrl: "https://identity.test/",
      serviceKey: "lookup-key",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(await lookup([id])).toEqual({ found: [], missing: [id] });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://identity.test/api/users/existence");
    expect(String(url)).not.toContain(id);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer lookup-key",
    );
    expect(JSON.parse(String(init?.body))).toEqual({ userIds: [id] });
  });

  test("throws on a non-200 or malformed answer instead of reporting missing", async () => {
    for (const response of [
      new Response("nope", { status: 404 }),
      new Response("err", { status: 500 }),
      Response.json({ missing: ["x"] }),
    ]) {
      const lookup = createIdpExistenceLookup({
        authBaseUrl: "https://identity.test",
        serviceKey: "k",
        fetchImpl: (async () => response) as unknown as typeof fetch,
      });
      await expect(lookup([crypto.randomUUID()])).rejects.toThrow();
    }
  });
});
