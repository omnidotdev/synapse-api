import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { createBillingProvider } from "@omnidotdev/providers/billing";

import { trackBillingAccounts } from "lib/billing/billingAccounts";
import { userTable } from "lib/db/schema";
import { createBillingWebhook } from "lib/providers/billing/webhooks";
import { userFactory } from "test/factories";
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

	test("a tier envelope for a user's billing account copies the tier into user.plan", async () => {
		const user = await userFactory.create(ctx.db, { plan: "free" });
		billingAccounts[user.identityProviderId] = ACCOUNT_USER;
		tiers[user.identityProviderId] = "free";

		// Synapse has read the user's entitlements, so the account maps to them
		await tierOf("user", user.identityProviderId);
		fetches[user.identityProviderId] = 0;

		tiers[user.identityProviderId] = "pro";
		const res = await send(
			envelope({ billingAccountId: ACCOUNT_USER, value: "pro" }),
		);
		expect(res.status).toBe(200);

		expect(await tierOf("user", user.identityProviderId)).toBe("pro");
		expect(fetches[user.identityProviderId]).toBe(1);

		// Wait for the async DB update (fire-and-forget)
		await new Promise((resolve) => setTimeout(resolve, 100));

		const [updated] = await ctx.db
			.select({ plan: userTable.plan })
			.from(userTable)
			.where(eq(userTable.identityProviderId, user.identityProviderId));

		expect(updated?.plan).toBe("pro");
		await expectNothingRefetched();
	});
});

/** Read both workspaces and compare their Aether fetch counts */
const expectRefetched = async (expected: Record<string, number>) => {
	await tierOf("organization", ORG_A);
	await tierOf("organization", ORG_B);
	expect(fetches).toMatchObject(expected);
};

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
