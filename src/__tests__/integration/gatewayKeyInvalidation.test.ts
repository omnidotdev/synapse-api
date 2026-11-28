import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { GATEWAY_SECRET, GATEWAY_URL } from "lib/config/env.config";
import { handleOrganizationDeleted } from "lib/idp/webhooks";
import { apiKeyFactory, userFactory, workspaceFactory } from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const ctx = setupTestContext();

/**
 * Capture the key hashes the API asks the gateway to evict. Invalidation is
 * fire-and-forget, so `waitFor` polls until the expected count arrives
 */
const captureInvalidations = (status = 204) => {
  const hashes: string[] = [];
  const secrets: (string | null)[] = [];

  mswServer.use(
    http.post(`${GATEWAY_URL}/internal/invalidate-key`, async ({ request }) => {
      secrets.push(request.headers.get("x-gateway-secret"));
      const body = (await request.json()) as { keyHash: string };
      hashes.push(body.keyHash);
      return new HttpResponse(null, { status });
    }),
  );

  const waitFor = async (count: number) => {
    const deadline = Date.now() + 2_000;
    while (hashes.length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // Let any unexpected extra calls land before asserting
    await new Promise((resolve) => setTimeout(resolve, 50));
    return hashes;
  };

  return { hashes, secrets, waitFor };
};

const REVOKE = /* GraphQL */ `
  mutation Revoke($id: UUID!) {
    revokeApiKey(id: $id)
  }
`;

const REMOVE_WORKSPACE = /* GraphQL */ `
  mutation Remove($id: UUID!) {
    removeWorkspace(id: $id)
  }
`;

describe("gateway key-cache invalidation", () => {
  test("revoking a key evicts it from the gateway with the gateway secret", async () => {
    const user = await userFactory.create(ctx.db);
    const key = await apiKeyFactory.create(ctx.db, { userId: user.id });
    const capture = captureInvalidations();

    const res = await ctx
      .graphqlAs(user)
      .execute<{ revokeApiKey: boolean }>(REVOKE, { id: key.id });

    expect(res.errors).toBeUndefined();
    expect(res.data?.revokeApiKey).toBe(true);
    expect(await capture.waitFor(1)).toEqual([key.keyHash]);
    expect(capture.secrets).toEqual([GATEWAY_SECRET ?? null]);
  });

  test("revoking an already-revoked key sends nothing", async () => {
    const user = await userFactory.create(ctx.db);
    const key = await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      revokedAt: new Date().toISOString(),
    });
    const capture = captureInvalidations();

    const res = await ctx
      .graphqlAs(user)
      .execute<{ revokeApiKey: boolean }>(REVOKE, { id: key.id });

    expect(res.data?.revokeApiKey).toBe(false);
    expect(await capture.waitFor(0)).toEqual([]);
  });

  test("a gateway failure never fails the revoke", async () => {
    const user = await userFactory.create(ctx.db);
    const key = await apiKeyFactory.create(ctx.db, { userId: user.id });
    const capture = captureInvalidations(500);

    const res = await ctx
      .graphqlAs(user)
      .execute<{ revokeApiKey: boolean }>(REVOKE, { id: key.id });

    expect(res.errors).toBeUndefined();
    expect(res.data?.revokeApiKey).toBe(true);
    expect(await capture.waitFor(1)).toEqual([key.keyHash]);
  });

  test("removing a workspace resource evicts its keys", async () => {
    const user = await userFactory.create(ctx.db);
    const workspace = await workspaceFactory.create(ctx.db);
    const scoped = await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      workspaceId: workspace.id,
    });
    await apiKeyFactory.create(ctx.db, { userId: user.id });
    const capture = captureInvalidations();

    const res = await ctx
      .graphqlAs(user)
      .execute<{ removeWorkspace: boolean }>(REMOVE_WORKSPACE, {
        id: workspace.id,
      });

    expect(res.errors).toBeUndefined();
    expect(res.data?.removeWorkspace).toBe(true);
    expect(await capture.waitFor(1)).toEqual([scoped.keyHash]);
  });

  test("deleting a workspace evicts every key it revoked", async () => {
    const user = await userFactory.create(ctx.db);
    const organizationId = crypto.randomUUID();
    const workspace = await workspaceFactory.create(ctx.db, { organizationId });
    const direct = await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      organizationId,
    });
    const scoped = await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      workspaceId: workspace.id,
    });
    await apiKeyFactory.create(ctx.db, {
      userId: user.id,
      organizationId: crypto.randomUUID(),
    });
    const capture = captureInvalidations();

    await handleOrganizationDeleted({
      eventType: "organization.deleted",
      organizationId,
      deletedAt: new Date().toISOString(),
    });

    expect((await capture.waitFor(2)).sort()).toEqual(
      [direct.keyHash, scoped.keyHash].sort(),
    );
  });
});
