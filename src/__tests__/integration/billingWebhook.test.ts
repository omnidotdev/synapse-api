import { createHmac } from "node:crypto";

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { createBillingProvider } from "@omnidotdev/providers/billing";

import { trackBillingAccounts } from "lib/billing/billingAccounts";
import { resolveEntitlements } from "lib/billing/lastKnownEntitlements";
import billingWebhook, {
	createBillingWebhook,
} from "lib/providers/billing/webhooks";
import { userTable } from "lib/db/schema";
import { userFactory } from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const WEBHOOK_SECRET = "test-billing-secret";

const app = new Elysia({ prefix: "/webhooks" }).use(billingWebhook);

// An IP literal so no DNS lookup; MSW answers the calls
const AETHER_URL = "http://127.0.0.1:43996";

/** Synapse tier Aether reports per user; absent is no billing account */
const aetherTiers: Record<string, string> = {};

/** The webhook backed by a (mocked) Aether, which user.plan is re-read from */
const aetherApp = new Elysia({ prefix: "/webhooks" }).use(
	createBillingWebhook(
		trackBillingAccounts(
			createBillingProvider({
				provider: "aether",
				baseUrl: AETHER_URL,
				serviceApiKey: "test-service-key",
				appId: "synapse",
			}),
			60_000,
		),
	),
);

beforeEach(() => {
	mswServer.use(
		http.get(
			`${AETHER_URL}/entitlements/:appId/:entityType/:entityId`,
			({ params }) => {
				const tier = aetherTiers[String(params.entityId)];
				if (!tier) return new HttpResponse(null, { status: 404 });

				return HttpResponse.json({
					billingAccountId: "billing-account",
					entityType: params.entityType,
					entityId: params.entityId,
					entitlementVersion: 1,
					entitlements: [{ featureKey: "tier", value: tier }],
				});
			},
		),
	);
});

const signPayload = (payload: string) =>
	createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex");

const sendWebhook = (body: Record<string, unknown>, signature?: string) => {
	const raw = JSON.stringify(body);

	return app.handle(
		new Request("http://test/webhooks/billing", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(signature !== undefined
					? { "x-billing-signature": signature }
					: {}),
			},
			body: raw,
		}),
	);
};

const ctx = setupTestContext();

describe("POST /webhooks/billing", () => {
	test("rejects request with missing signature", async () => {
		const res = await sendWebhook({ eventType: "entitlement.created" });
		expect(res.status).toBe(401);
		const body = await res.json();
		expect(body.error).toBe("Missing signature");
	});

	test("rejects request with invalid signature", async () => {
		const payload = JSON.stringify({ eventType: "entitlement.created" });

		const res = await app.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": "bad-signature",
				},
				body: payload,
			}),
		);
		expect(res.status).toBe(401);
		const body = await res.json();
		expect(body.error).toBe("Invalid signature");
	});

	test("accepts valid signature and returns 200", async () => {
		const payload = JSON.stringify({
			eventType: "entitlement.created",
			entityType: "user",
			entityId: "test-entity",
			productId: "synapse",
			featureKey: "max_api_keys",
			value: 25,
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await app.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.received).toBe(true);
	});

	test("syncs user.plan when tier entitlement changes", async () => {
		const user = await userFactory.create(ctx.db, { plan: "free" });
		aetherTiers[user.identityProviderId] = "pro";

		const payload = JSON.stringify({
			eventType: "entitlement.updated",
			entityType: "user",
			entityId: user.identityProviderId,
			productId: "synapse",
			featureKey: "tier",
			value: "pro",
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await aetherApp.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);

		// Wait for the async DB update (fire-and-forget)
		await new Promise((resolve) => setTimeout(resolve, 100));

		const [updated] = await ctx.db
			.select({ plan: userTable.plan })
			.from(userTable)
			.where(eq(userTable.identityProviderId, user.identityProviderId));

		expect(updated.plan).toBe("pro");
	});

	test("an entitlement change forgets the tier remembered for outages", async () => {
		const entityId = crypto.randomUUID();
		const answers = [
			{
				status: "success" as const,
				data: { entitlements: [{ featureKey: "tier", value: "pro" }] } as never,
			},
			{ status: "unavailable" as const, error: "503" },
		];
		const provider = { getEntitlementsResult: async () => answers.shift()! };

		await resolveEntitlements(provider, "organization", entityId, "synapse");

		const payload = JSON.stringify({
			eventType: "entitlement.updated",
			entityType: "organization",
			entityId,
			productId: "synapse",
			featureKey: "tier",
			value: "free",
			version: 2,
			timestamp: new Date().toISOString(),
		});

		const res = await app.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);
		expect(res.status).toBe(200);

		// Aether is now down: the pre-downgrade tier must not be served
		expect(
			await resolveEntitlements(provider, "organization", entityId, "synapse"),
		).toBeNull();
	});

	test("resets user.plan to free on entitlement.deleted", async () => {
		const user = await userFactory.create(ctx.db, { plan: "pro" });

		const payload = JSON.stringify({
			eventType: "entitlement.deleted",
			entityType: "user",
			entityId: user.identityProviderId,
			productId: "synapse",
			featureKey: "tier",
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await app.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);

		await new Promise((resolve) => setTimeout(resolve, 100));

		const [downgraded] = await ctx.db
			.select({ plan: userTable.plan })
			.from(userTable)
			.where(eq(userTable.identityProviderId, user.identityProviderId));

		// Plan should reset to free when entitlement is deleted (e.g. subscription cancelled)
		expect(downgraded.plan).toBe("free");
	});

	test("accepts requests on /webhooks/entitlements alias", async () => {
		const payload = JSON.stringify({
			eventType: "entitlement.created",
			entityType: "user",
			entityId: "test-entity-alias",
			productId: "synapse",
			featureKey: "max_api_keys",
			value: 25,
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await app.handle(
			new Request("http://test/webhooks/entitlements", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.received).toBe(true);
	});

	test("rejects missing signature on /webhooks/entitlements alias", async () => {
		const res = await app.handle(
			new Request("http://test/webhooks/entitlements", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ eventType: "entitlement.created" }),
			}),
		);

		expect(res.status).toBe(401);
		const body = await res.json();
		expect(body.error).toBe("Missing signature");
	});

	test("syncs user.plan via /webhooks/entitlements alias", async () => {
		const user = await userFactory.create(ctx.db, { plan: "free" });
		aetherTiers[user.identityProviderId] = "pro";

		const payload = JSON.stringify({
			eventType: "entitlement.updated",
			entityType: "user",
			entityId: user.identityProviderId,
			productId: "synapse",
			featureKey: "tier",
			value: "pro",
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await aetherApp.handle(
			new Request("http://test/webhooks/entitlements", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);

		// Wait for the async DB update (fire-and-forget)
		await new Promise((resolve) => setTimeout(resolve, 100));

		const [updated] = await ctx.db
			.select({ plan: userTable.plan })
			.from(userTable)
			.where(eq(userTable.identityProviderId, user.identityProviderId));

		expect(updated.plan).toBe("pro");
	});

	test("ignores non-tier feature keys", async () => {
		const user = await userFactory.create(ctx.db, { plan: "free" });

		const payload = JSON.stringify({
			eventType: "entitlement.updated",
			entityType: "user",
			entityId: user.identityProviderId,
			productId: "synapse",
			featureKey: "max_api_keys",
			value: 25,
			version: 1,
			timestamp: new Date().toISOString(),
		});

		const res = await app.handle(
			new Request("http://test/webhooks/billing", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"x-billing-signature": signPayload(payload),
				},
				body: payload,
			}),
		);

		expect(res.status).toBe(200);

		await new Promise((resolve) => setTimeout(resolve, 100));

		const [unchanged] = await ctx.db
			.select({ plan: userTable.plan })
			.from(userTable)
			.where(eq(userTable.identityProviderId, user.identityProviderId));

		expect(unchanged.plan).toBe("free");
	});
});
