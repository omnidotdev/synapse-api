import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, test, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { createBillingProvider } from "@omnidotdev/providers/billing";

import {
	entitlementCacheTarget,
	organizationIdOf,
	trackBillingAccounts,
} from "lib/billing/billingAccounts";
import { userTable } from "lib/db/schema";
import { generateApiKey } from "lib/crypto";
import { createBillingWebhook } from "lib/providers/billing/webhooks";
import { createResolveKeyRoute } from "lib/routes/resolveKey";
import { apiKeyFactory, userFactory } from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

/**
 * Entitlement events must drop exactly the cache entries the billing provider
 * keeps for the affected workspace (or user). The real Aether provider is used
 * (only Aether's HTTP API is mocked) so the test exercises the provider's own
 * cache keys, which is where a mismatch would hide
 */

// An IP literal so no DNS lookup; MSW answers the calls
const AETHER_URL = "http://127.0.0.1:43998";
const WEBHOOK_SECRET = "test-billing-secret";

const ORG_A = "cache-org-a";
const ORG_B = "cache-org-b";
const ACCOUNT_A = "cache-billing-account-a";
const ACCOUNT_B = "cache-billing-account-b";
const ACCOUNT_USER = "cache-billing-account-user";

const ctx = setupTestContext();

const billingAccounts: Record<string, string> = {
	[ORG_A]: ACCOUNT_A,
	[ORG_B]: ACCOUNT_B,
};

/** Tier Aether currently reports per entity */
const tiers: Record<string, string> = {};

/** Aether entitlement fetches per entity */
const fetches: Record<string, number> = {};

const provider = trackBillingAccounts(
	createBillingProvider({
		provider: "aether",
		baseUrl: AETHER_URL,
		serviceApiKey: "test-service-key",
		appId: "synapse",
	}),
	60_000,
);

const app = new Elysia({ prefix: "/webhooks" }).use(
	createBillingWebhook(provider),
);

const tierOf = async (entityType: string, entityId: string) =>
	(await provider.getEntitlements(entityType, entityId, "synapse"))
		?.entitlements[0]?.value;

const send = (body: unknown, signature?: string | null) => {
	const raw = typeof body === "string" ? body : JSON.stringify(body);

	return app.handle(
		new Request("http://test/webhooks/billing", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(signature === null
					? {}
					: {
							"x-billing-signature":
								signature ??
								createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex"),
						}),
			},
			body: raw,
		}),
	);
};

/** A Vortex envelope delivery of an Aether entitlement event */
const envelope = (data: Record<string, unknown>, type = "updated") => ({
	specversion: "1.0",
	id: crypto.randomUUID(),
	type: `aether.entitlement.${type}`,
	source: "omni.aether",
	time: new Date().toISOString(),
	// The platform org that emitted the event, never the customer workspace
	organizationid: ORG_B,
	data: { appId: "synapse", featureKey: "tier", version: 2, ...data },
});

/** The flat shape the envelope-mode subscription transform delivers */
const transformed = (billingAccountId: string, type = "updated") => ({
	eventType: `entitlement.${type}`,
	entityType: "billingAccount",
	entityId: billingAccountId,
	productId: "synapse",
	featureKey: "tier",
	value: "team",
	version: 2,
	timestamp: new Date().toISOString(),
	billingAccountId,
});

beforeEach(async () => {
	mswServer.use(
		http.get(
			`${AETHER_URL}/entitlements/:appId/:entityType/:entityId`,
			({ params }) => {
				const entityId = String(params.entityId);
				fetches[entityId] = (fetches[entityId] ?? 0) + 1;

				return HttpResponse.json({
					billingAccountId: billingAccounts[entityId],
					entityType: params.entityType,
					entityId,
					entitlementVersion: 1,
					entitlements: [{ featureKey: "tier", value: tiers[entityId] }],
				});
			},
		),
	);

	tiers[ORG_A] = "pro";
	tiers[ORG_B] = "pro";

	// Warm both workspaces' caches
	await tierOf("organization", ORG_A);
	await tierOf("organization", ORG_B);

	fetches[ORG_A] = 0;
	fetches[ORG_B] = 0;
});

const expectNothingRefetched = async () => {
	await tierOf("organization", ORG_A);
	await tierOf("organization", ORG_B);
	expect(fetches).toMatchObject({ [ORG_A]: 0, [ORG_B]: 0 });
};

describe("entitlement events invalidate cached plan limits", () => {
	test("serves repeat reads from the cache", async () => {
		await expectNothingRefetched();
	});

	test("an envelope for a workspace's billing account refetches only that workspace", async () => {
		tiers[ORG_A] = "team";
		tiers[ORG_B] = "team";

		const res = await send(envelope({ billingAccountId: ACCOUNT_A }));
		expect(res.status).toBe(200);

		expect(await tierOf("organization", ORG_A)).toBe("team");
		expect(fetches[ORG_A]).toBe(1);

		// Unrelated workspace keeps its cached (old) plan
		expect(await tierOf("organization", ORG_B)).toBe("pro");
		expect(fetches[ORG_B]).toBe(0);
	});

	test("the envelope-mode transform shape refetches only that workspace", async () => {
		const res = await send(transformed(ACCOUNT_B, "deleted"));
		expect(res.status).toBe(200);

		await expectRefetched({ [ORG_A]: 0, [ORG_B]: 1 });
	});

	test("the data-mode transform shape (no eventType) still refetches", async () => {
		const { eventType: _untyped, ...flat } = transformed(ACCOUNT_A);
		const res = await send(flat);
		expect(res.status).toBe(200);

		await expectRefetched({ [ORG_A]: 1, [ORG_B]: 0 });
	});

	test("an event naming the workspace invalidates it directly", async () => {
		await send(envelope({ billingAccountId: "unseen", organizationId: ORG_B }));

		await expectRefetched({ [ORG_A]: 0, [ORG_B]: 1 });
	});

	/** A user Synapse has read entitlements for, billed to ACCOUNT_USER */
	const userOnPlan = async (plan: "free" | "pro" | "team") => {
		const user = await userFactory.create(ctx.db, { plan });
		billingAccounts[user.identityProviderId] = ACCOUNT_USER;
		tiers[user.identityProviderId] = plan;

		// Synapse has read the user's entitlements, so the account maps to them
		await tierOf("user", user.identityProviderId);
		fetches[user.identityProviderId] = 0;

		return user;
	};

	const planOf = async (identityProviderId: string) =>
		(
			await ctx.db
				.select({ plan: userTable.plan })
				.from(userTable)
				.where(eq(userTable.identityProviderId, identityProviderId))
		)[0]?.plan;

	test("a tier envelope for a user's billing account syncs user.plan from Aether", async () => {
		const user = await userOnPlan("free");

		tiers[user.identityProviderId] = "pro";
		const res = await send(
			envelope({ billingAccountId: ACCOUNT_USER, value: "pro" }),
		);
		expect(res.status).toBe(200);

		expect(await planOf(user.identityProviderId)).toBe("pro");
		expect(await tierOf("user", user.identityProviderId)).toBe("pro");
		expect(fetches[user.identityProviderId]).toBe(1);
		await expectNothingRefetched();
	});

	test("a retried older event cannot move user.plan back", async () => {
		const user = await userOnPlan("pro");

		// Aether has since moved the user to team; the delivery is an older
		// event, retried, still carrying pro
		tiers[user.identityProviderId] = "team";
		await send(
			envelope({ billingAccountId: ACCOUNT_USER, value: "pro", version: 1 }),
		);

		expect(await planOf(user.identityProviderId)).toBe("team");
	});
});

/** Read both workspaces and compare their Aether fetch counts */
const expectRefetched = async (expected: Record<string, number>) => {
	await tierOf("organization", ORG_A);
	await tierOf("organization", ORG_B);
	expect(fetches).toMatchObject(expected);
};

describe("the cleared-entries log line", () => {
	/** Capture what the handler logs while sending */
	const logged = async (send: () => Promise<unknown>) => {
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			await send();
			return log.mock.calls
				.map((args) => args.map(String).join(" "))
				.filter((line) => line.startsWith("Entitlement "));
		} finally {
			log.mockRestore();
		}
	};

	test("counts the live cached entries a change removed", async () => {
		expect(await logged(() => send(envelope({ billingAccountId: ACCOUNT_A })))).toEqual([
			"Entitlement entitlement.updated cleared 1 cached limit entries for 1 workspace(s)",
		]);

		// The entry is gone, so a repeat clears nothing
		expect(await logged(() => send(envelope({ billingAccountId: ACCOUNT_A })))).toEqual([
			"Entitlement entitlement.updated cleared 0 cached limit entries for 1 workspace(s)",
		]);
	});

	test("an account never read here clears nothing", async () => {
		expect(await logged(() => send(envelope({ billingAccountId: "never-read" })))).toEqual([
			"Entitlement entitlement.updated cleared 0 cached limit entries for 0 workspace(s)",
		]);
	});
});

describe("ignored entitlement events keep every cache", () => {
	test("rejects an unsigned event", async () => {
		const res = await send(envelope({ billingAccountId: ACCOUNT_A }), null);
		expect(res.status).toBe(401);
		await expectNothingRefetched();
	});

	test("rejects a forged signature", async () => {
		const res = await send(
			envelope({ billingAccountId: ACCOUNT_A }),
			"0".repeat(64),
		);
		expect(res.status).toBe(401);
		await expectNothingRefetched();
	});

	test("rejects a body that is not JSON", async () => {
		const res = await send("{not json");
		expect(res.status).toBe(400);
		await expectNothingRefetched();
	});

	test.each([
		["an array", [ACCOUNT_A]],
		["a JSON string", JSON.stringify(ACCOUNT_A)],
		["an empty object", {}],
		["no ids", envelope({ billingAccountId: undefined })],
		["blank ids", envelope({ billingAccountId: "", organizationId: "" })],
		["a non-string id", envelope({ billingAccountId: { id: ACCOUNT_A } })],
	])("ignores %s", async (_label, body) => {
		const res = await send(body);
		expect(res.status).toBe(200);
		await expectNothingRefetched();
	});

	test("ignores another product's entitlements", async () => {
		await send(envelope({ billingAccountId: ACCOUNT_A, appId: "runa" }));
		await expectNothingRefetched();
	});

	test("ignores events that are not entitlement changes", async () => {
		await send({
			...envelope({ billingAccountId: ACCOUNT_A }),
			type: "aether.subscription.changed",
		});
		await expectNothingRefetched();
	});
});

describe("the read path and the entitlement handler share one cache key", () => {
	/** The gateway key resolution route, reading through the same provider */
	const resolveKeyApp = new Elysia().use(createResolveKeyRoute(provider));

	/** A direct key owned by a fresh workspace, billed to its own account */
	const workspaceKey = async () => {
		const organizationId = crypto.randomUUID();
		billingAccounts[organizationId] = `cache-billing-account-${organizationId}`;
		tiers[organizationId] = "pro";

		const user = await userFactory.create(ctx.db);
		const { raw, hash, hint } = generateApiKey();
		await apiKeyFactory.create(ctx.db, {
			userId: user.id,
			organizationId,
			keyHash: hash,
			keyHint: hint,
		});

		return {
			organizationId,
			billingAccountId: billingAccounts[organizationId],
			raw,
		};
	};

	/** Resolve a key through the real read path, as the gateway does */
	const resolve = async (raw: string) => {
		const res = await resolveKeyApp.handle(
			new Request("http://test/internal/resolve-key", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-gateway-secret": "test-gateway-secret",
				},
				body: JSON.stringify({ key: raw }),
			}),
		);
		expect(res.status).toBe(200);
	};

	/**
	 * Resolve a workspace's key, send a signed entitlement event naming its
	 * billing account or the workspace itself through the real handler, then
	 * resolve again
	 * @returns The arguments the read path and the handler keyed the provider
	 * cache on, and how many reads after the event reached Aether
	 */
	const readThenSend = async (
		names: "workspace's billing account" | "workspace",
	) => {
		const { organizationId, billingAccountId, raw } = await workspaceKey();
		const read = spyOn(provider, "getEntitlementsResult");
		const invalidate = spyOn(provider, "invalidateCache");

		try {
			await resolve(raw);
			await resolve(raw);
			// The second read was served from the cache entry the first one wrote
			expect(fetches[organizationId]).toBe(1);

			const res = await send(
				names === "workspace's billing account"
					? envelope({ billingAccountId })
					: envelope({ billingAccountId: "unseen", organizationId }),
			);
			expect(res.status).toBe(200);

			fetches[organizationId] = 0;
			await resolve(raw);

			return {
				target: entitlementCacheTarget(organizationIdOf({ organizationId })),
				readArgs: read.mock.calls,
				clearArgs: invalidate.mock.calls,
				refetched: fetches[organizationId],
			};
		} finally {
			read.mockRestore();
			invalidate.mockRestore();
		}
	};

	test.each([
		"workspace's billing account",
		"workspace",
	] as const)("an event naming the %s clears the key the read wrote", async (names) => {
		const { target, readArgs, clearArgs, refetched } =
			await readThenSend(names);

		// Both sides key on the shared helper's target, so neither can change its
		// key shape alone
		const { entityType, entityId } = target;

		expect(readArgs).toEqual([
			[entityType, entityId, "synapse"],
			[entityType, entityId, "synapse"],
			[entityType, entityId, "synapse"],
		]);
		expect(clearArgs).toEqual([[entityType, entityId]]);

		// The provider cache entry the read wrote is gone
		expect(refetched).toBe(1);
	});
});
