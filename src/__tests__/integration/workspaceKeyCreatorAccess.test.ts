import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { AUTH_WEBHOOK_SECRET, GATEWAY_URL } from "lib/config/env.config";
import { generateApiKey } from "lib/crypto";
import { apiKeyTable } from "lib/db/schema";
import idpWebhook from "lib/idp/webhooks";
import { billing } from "lib/providers";
import { createResolveKeyRoute } from "lib/routes/resolveKey";
import { apiKeyFactory, userFactory, workspaceFactory } from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { CheckCreatorAccess } from "lib/authz/keyCreatorAccess";
import type { InsertApiKey } from "lib/db/schema";

const GATEWAY_SECRET = "test-gateway-secret";

const ctx = setupTestContext();

type Role = "owner" | "admin" | "member";

/**
 * A Warden stand-in: each creator's role per organization. An absent entry is
 * a creator who is not (or no longer) a member
 */
const wardenRoles = () => {
	const roles = new Map<string, Role>();
	let outage = false;
	const calls: Parameters<CheckCreatorAccess>[] = [];

	const check: CheckCreatorAccess = async (idpId, organizationId, relation) => {
		calls.push([idpId, organizationId, relation]);
		if (outage) return "unavailable";
		const role = roles.get(`${idpId}:${organizationId}`);
		if (!role) return "denied";
		if (relation === "admin" && role === "member") return "denied";
		return "allowed";
	};

	return {
		check,
		calls,
		set: (idpId: string, organizationId: string, role: Role | null) => {
			if (role) roles.set(`${idpId}:${organizationId}`, role);
			else roles.delete(`${idpId}:${organizationId}`);
		},
		down: () => {
			outage = true;
		},
	};
};

const resolveWith = (check: CheckCreatorAccess, key: string) => {
	// Aether has no account for anyone here, so every key resolves as Free
	const entitlements = spyOn(billing, "getEntitlementsResult").mockResolvedValue(
		{ status: "not_found" },
	);
	const app = new Elysia().use(createResolveKeyRoute(billing, check));

	return app
		.handle(
			new Request("http://test/internal/resolve-key", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-gateway-secret": GATEWAY_SECRET,
				},
				body: JSON.stringify({ key }),
			}),
		)
		.finally(() => entitlements.mockRestore());
};

/** Seed a key for a user, returning the raw secret too */
const seedKey = async (
	userId: string,
	values: Partial<InsertApiKey> = {},
) => {
	const { raw, hash, hint } = generateApiKey();
	const apiKey = await apiKeyFactory.create(ctx.db, {
		userId,
		keyHash: hash,
		keyHint: hint,
		mode: "byok",
		...values,
	});
	return { apiKey, raw };
};

describe("resolve-key checks a workspace key's creator", () => {
	test("a creator who is still an admin keeps the key working", async () => {
		const warden = wardenRoles();
		const organizationId = crypto.randomUUID();
		const user = await userFactory.create(ctx.db);
		const { raw } = await seedKey(user.id, { organizationId });
		warden.set(user.identityProviderId, organizationId, "admin");

		const res = await resolveWith(warden.check, raw);

		expect(res.status).toBe(200);
		expect(warden.calls).toEqual([
			[user.identityProviderId, organizationId, "admin"],
		]);
	});

	test("a creator who left the workspace can no longer use the key", async () => {
		const warden = wardenRoles();
		const organizationId = crypto.randomUUID();
		const user = await userFactory.create(ctx.db);
		const { raw } = await seedKey(user.id, { organizationId });

		const res = await resolveWith(warden.check, raw);

		expect(res.status).toBe(404);
		expect((await res.json()).error).toBe("creator_access_revoked");
	});

	test("a creator demoted below admin can no longer use the key", async () => {
		const warden = wardenRoles();
		const organizationId = crypto.randomUUID();
		const user = await userFactory.create(ctx.db);
		const { raw } = await seedKey(user.id, { organizationId });
		warden.set(user.identityProviderId, organizationId, "member");

		const res = await resolveWith(warden.check, raw);

		expect(res.status).toBe(404);
		expect((await res.json()).error).toBe("creator_access_revoked");
	});

	test("refuses without caching an allow when authorization cannot answer", async () => {
		const warden = wardenRoles();
		const organizationId = crypto.randomUUID();
		const user = await userFactory.create(ctx.db);
		const { raw } = await seedKey(user.id, { organizationId });
		warden.set(user.identityProviderId, organizationId, "owner");
		warden.down();

		const res = await resolveWith(warden.check, raw);

		expect(res.status).toBe(503);
		expect((await res.json()).error).toBe("authorization_unavailable");
	});

	test("a legacy key scoped to a workspace resource needs its creator to stay a member", async () => {
		const warden = wardenRoles();
		const workspace = await workspaceFactory.create(ctx.db);
		const user = await userFactory.create(ctx.db);
		const { raw } = await seedKey(user.id, { workspaceId: workspace.id });

		warden.set(user.identityProviderId, workspace.organizationId, "member");
		expect((await resolveWith(warden.check, raw)).status).toBe(200);
		expect(warden.calls.at(-1)).toEqual([
			user.identityProviderId,
			workspace.organizationId,
			"member",
		]);

		warden.set(user.identityProviderId, workspace.organizationId, null);
		expect((await resolveWith(warden.check, raw)).status).toBe(404);
	});

	test("product keys and unscoped personal keys are not checked", async () => {
		const warden = wardenRoles();
		const user = await userFactory.create(ctx.db);
		const personal = await seedKey(user.id);
		const product = await seedKey(user.id, {
			mode: "managed",
			appId: "facet",
			billingEntityType: "organization",
			billingEntityId: crypto.randomUUID(),
		});

		expect((await resolveWith(warden.check, personal.raw)).status).toBe(200);
		expect((await resolveWith(warden.check, product.raw)).status).toBe(200);
		expect(warden.calls).toEqual([]);
	});
});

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

const revokedAt = async (id: string) => {
	const [row] = await ctx.db
		.select({ revokedAt: apiKeyTable.revokedAt })
		.from(apiKeyTable)
		.where(eq(apiKeyTable.id, id));
	return row?.revokedAt ?? null;
};

const minutesAgo = (minutes: number) =>
	new Date(Date.now() - minutes * 60_000).toISOString();

/** Let fire-and-forget gateway evictions settle */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("IDP membership events revoke workspace keys", () => {
	test("member.removed revokes only that member's earlier keys in that workspace", async () => {
		const evicted = captureEvictions();
		const organizationId = crypto.randomUUID();
		const otherOrganizationId = crypto.randomUUID();
		const workspace = await workspaceFactory.create(ctx.db, { organizationId });
		const member = await userFactory.create(ctx.db);
		const colleague = await userFactory.create(ctx.db);

		const owned = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});
		const resourceScoped = await seedKey(member.id, {
			workspaceId: workspace.id,
			createdAt: minutesAgo(10),
		});
		const elsewhere = await seedKey(member.id, {
			organizationId: otherOrganizationId,
			createdAt: minutesAgo(10),
		});
		const productKey = await seedKey(member.id, {
			mode: "managed",
			appId: "facet",
			billingEntityType: "organization",
			billingEntityId: organizationId,
			createdAt: minutesAgo(10),
		});
		const madeAfter = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(1),
		});
		const colleagueKey = await seedKey(colleague.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});

		const res = await post({
			eventType: "member.removed",
			organizationId,
			userId: member.identityProviderId,
			timestamp: minutesAgo(5),
		});
		await settle();

		expect(res.status).toBe(200);
		expect(await revokedAt(owned.apiKey.id)).not.toBeNull();
		expect(await revokedAt(resourceScoped.apiKey.id)).not.toBeNull();
		expect(await revokedAt(elsewhere.apiKey.id)).toBeNull();
		expect(await revokedAt(productKey.apiKey.id)).toBeNull();
		expect(await revokedAt(madeAfter.apiKey.id)).toBeNull();
		expect(await revokedAt(colleagueKey.apiKey.id)).toBeNull();
		expect(evicted.sort()).toEqual(
			[owned.apiKey.keyHash, resourceScoped.apiKey.keyHash].sort(),
		);
	});

	test("a replayed removal does not revoke a key made after the member rejoined", async () => {
		captureEvictions();
		const organizationId = crypto.randomUUID();
		const member = await userFactory.create(ctx.db);
		const before = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});
		const event = {
			eventType: "member.removed",
			organizationId,
			userId: member.identityProviderId,
			timestamp: minutesAgo(5),
		};

		expect((await post(event)).status).toBe(200);
		const firstRevocation = await revokedAt(before.apiKey.id);
		expect(firstRevocation).not.toBeNull();

		const rejoined = await seedKey(member.id, { organizationId });
		expect((await post(event)).status).toBe(200);
		await settle();

		expect(await revokedAt(rejoined.apiKey.id)).toBeNull();
		// Idempotent: the earlier revocation is not rewritten
		expect(await revokedAt(before.apiKey.id)).toBe(firstRevocation);
	});

	test("an event time in the future is capped at now", async () => {
		captureEvictions();
		const organizationId = crypto.randomUUID();
		const member = await userFactory.create(ctx.db);
		const ahead = await seedKey(member.id, {
			organizationId,
			createdAt: new Date(Date.now() + 30 * 60_000).toISOString(),
		});

		const res = await post({
			eventType: "member.removed",
			organizationId,
			userId: member.identityProviderId,
			timestamp: new Date(Date.now() + 60 * 60_000).toISOString(),
		});

		expect(res.status).toBe(200);
		expect(await revokedAt(ahead.apiKey.id)).toBeNull();
	});

	test("member.role_changed to member revokes the keys only an admin may hold", async () => {
		captureEvictions();
		const organizationId = crypto.randomUUID();
		const workspace = await workspaceFactory.create(ctx.db, { organizationId });
		const member = await userFactory.create(ctx.db);
		const key = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});
		// a legacy resource-scoped key only needs membership, which they keep
		const resourceScoped = await seedKey(member.id, {
			workspaceId: workspace.id,
			createdAt: minutesAgo(10),
		});

		const res = await post({
			eventType: "member.role_changed",
			organizationId,
			userId: member.identityProviderId,
			oldRole: "admin",
			newRole: "member",
			timestamp: minutesAgo(5),
		});

		expect(res.status).toBe(200);
		expect(await revokedAt(key.apiKey.id)).not.toBeNull();
		expect(await revokedAt(resourceScoped.apiKey.id)).toBeNull();
	});

	test("member.role_changed between admin and owner keeps the keys", async () => {
		const organizationId = crypto.randomUUID();
		const member = await userFactory.create(ctx.db);
		const key = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});

		const res = await post({
			eventType: "member.role_changed",
			organizationId,
			userId: member.identityProviderId,
			oldRole: "owner",
			newRole: "admin",
			timestamp: minutesAgo(5),
		});

		expect(res.status).toBe(200);
		expect(await revokedAt(key.apiKey.id)).toBeNull();
	});

	test("member.role_changed without a new role changes nothing", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const organizationId = crypto.randomUUID();
		const member = await userFactory.create(ctx.db);
		const key = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});

		try {
			const res = await post({
				eventType: "member.role_changed",
				organizationId,
				userId: member.identityProviderId,
				timestamp: minutesAgo(5),
			});

			expect(res.status).toBe(200);
			expect(await revokedAt(key.apiKey.id)).toBeNull();
		} finally {
			warn.mockRestore();
		}
	});

	test("a member Synapse never saw is a no-op", async () => {
		const res = await post({
			eventType: "member.removed",
			organizationId: crypto.randomUUID(),
			userId: crypto.randomUUID(),
			timestamp: new Date().toISOString(),
		});

		expect(res.status).toBe(200);
	});

	test("refuses a membership event with a malformed id or no usable time", async () => {
		const organizationId = crypto.randomUUID();
		const member = await userFactory.create(ctx.db);
		const key = await seedKey(member.id, {
			organizationId,
			createdAt: minutesAgo(10),
		});
		const base = {
			eventType: "member.removed",
			organizationId,
			userId: member.identityProviderId,
		};

		expect((await post({ ...base, userId: "not-a-uuid" })).status).toBe(400);
		expect((await post({ ...base, organizationId: "nope" })).status).toBe(400);
		expect((await post(base)).status).toBe(400);
		expect((await post({ ...base, timestamp: "yesterday" })).status).toBe(400);
		expect(await revokedAt(key.apiKey.id)).toBeNull();
	});
});
