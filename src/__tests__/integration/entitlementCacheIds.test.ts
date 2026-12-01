import { createHmac } from "node:crypto";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { HttpResponse, http } from "msw";

import { createBillingProvider } from "@omnidotdev/providers/billing";

import { trackBillingAccounts } from "lib/billing/billingAccounts";
import { parseProductScope } from "lib/billing/productScope";
import { AUTH_BASE_URL } from "lib/config/env.config";
import { generateApiKey } from "lib/crypto";
import { clearMembershipCache } from "lib/idp";
import { billing } from "lib/providers";
import { createBillingWebhook } from "lib/providers/billing/webhooks";
import { createResolveKeyRoute } from "lib/routes/resolveKey";
import resolveProviderKeysRoute from "lib/routes/resolveProviderKeys";
import { apiKeyFactory, userFactory, workspaceFactory } from "test/factories";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { InsertApiKey, SelectUser, SelectWorkspace } from "lib/db/schema";

/**
 * Every entitlement read path must cache under the id an entitlement event
 * clears: a user under their identity provider id (never Synapse's local user
 * id), a workspace under its Omni organization id (never its row id or slug).
 * The branded ids make a wrong id a type error in typed code; these tests
 * cover what types cannot reach, the generated GraphQL schema (compiled with
 * `@ts-nocheck`) and ids that cross JSON. Each read runs through its real
 * entry point and the real Aether provider cache (only Aether's HTTP API is
 * mocked), with a user whose local id differs from their identity provider id
 * and a workspace whose slug and row id differ from its organization id
 */

// An IP literal so no DNS lookup; MSW answers the calls
const AETHER_URL = "http://127.0.0.1:43997";
const WEBHOOK_SECRET = "test-billing-secret";

const ctx = setupTestContext();

/** The real Aether provider, whose own cache keys are under test */
const aether = trackBillingAccounts(
	createBillingProvider({
		provider: "aether",
		baseUrl: AETHER_URL,
		serviceApiKey: "test-service-key",
		appId: "synapse",
	}),
	60_000,
);

const webhook = new Elysia({ prefix: "/webhooks" }).use(
	createBillingWebhook(aether),
);
const resolveKeyApp = new Elysia().use(createResolveKeyRoute(aether));
const resolveProviderKeysApp = new Elysia().use(resolveProviderKeysRoute);

/** Aether entitlement fetches per provider cache key (`type:id:product`) */
let fetches: Record<string, number> = {};

/** Plan limits generous enough that repeated reads never hit a cap */
const ENTITLEMENTS = [
	{ featureKey: "tier", value: "team" },
	{ featureKey: "max_api_keys", value: -1 },
	{ featureKey: "max_workspaces", value: -1 },
	{ featureKey: "max_provider_keys", value: -1 },
	{ featureKey: "byok_enabled", value: true },
	{ featureKey: "audit_logs", value: 1 },
	{ featureKey: "analytics_retention_days", value: -1 },
];

/** Members the identity provider reports per organization */
const members: Record<string, string[]> = {};

/** Audit log lines written so far */
let auditLines: string[] = [];

beforeEach(() => {
	fetches = {};
	auditLines = [];
	clearMembershipCache();

	mswServer.use(
		http.get(
			`${AETHER_URL}/entitlements/:appId/:entityType/:entityId`,
			({ params }) => {
				const key = `${params.entityType}:${params.entityId}:${params.appId}`;
				fetches[key] = (fetches[key] ?? 0) + 1;

				return HttpResponse.json({
					billingAccountId: `account-${params.entityId}`,
					entityType: params.entityType,
					entityId: params.entityId,
					entitlementVersion: 1,
					entitlements: ENTITLEMENTS,
				});
			},
		),
		http.get(`${AUTH_BASE_URL}/api/organization/members`, ({ request }) => {
			const orgId = new URL(request.url).searchParams.get("orgId") ?? "";
			return HttpResponse.json({
				data: (members[orgId] ?? []).map((userId) => ({ userId })),
			});
		}),
	);

	// Plugins, routes and the audit log read through the shared provider; send
	// them to the real Aether provider so its cache keys are the ones under test
	spyOn(billing, "getEntitlements").mockImplementation((...args) =>
		aether.getEntitlements(...args),
	);
	spyOn(billing, "getEntitlementsResult").mockImplementation((...args) =>
		aether.getEntitlementsResult(...args),
	);

	const log = console.log;
	spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		const line = args.map(String).join(" ");
		if (line.includes('"level":"audit"')) auditLines.push(line);
		else if (!line.startsWith("Entitlement ")) log(...args);
	});
});

afterEach(() => {
	(billing.getEntitlements as unknown as { mockRestore(): void }).mockRestore();
	(
		billing.getEntitlementsResult as unknown as { mockRestore(): void }
	).mockRestore();
	(console.log as unknown as { mockRestore(): void }).mockRestore();
});

/** A user whose local row id is not their identity provider id */
const createUser = async () => {
	const user = await userFactory.create(ctx.db);
	expect(user.id).not.toBe(user.identityProviderId);
	return user;
};

/**
 * A workspace whose row id and slug are not its organization id, with the
 * user as a member of its organization
 */
const createWorkspace = async (user: SelectUser) => {
	const workspace = await workspaceFactory.create(ctx.db);
	expect(workspace.id).not.toBe(workspace.organizationId);
	expect(workspace.slug).not.toBe(workspace.organizationId);
	members[workspace.organizationId] = [user.identityProviderId];
	return workspace;
};

/** Run a GraphQL operation as the user and require it to succeed */
const graphqlAs = async (
	user: SelectUser,
	query: string,
	variables: Record<string, unknown>,
) => {
	const result = await ctx.graphqlAs(user).execute(query, variables);
	expect(result.errors).toBeUndefined();
	return result.data as Record<string, unknown>;
};

/** Audit entries written so far for an action */
const audited = (action: string) =>
	auditLines.filter((line) => line.includes(`"action":"${action}"`)).length;

/**
 * Run a mutation and wait for the fire-and-forget audit entry it writes after
 * its entitlement read
 */
const withAudit = async (action: string, mutate: () => Promise<unknown>) => {
	const before = audited(action);
	await mutate();

	const deadline = Date.now() + 2_000;
	while (audited(action) === before && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, 10));

	expect(audited(action)).toBe(before + 1);
};

/** Send a signed Aether entitlement event naming one entity */
const sendEventNaming = async (
	entityType: "organization" | "user",
	entityId: string,
) => {
	const data =
		entityType === "organization"
			? { organizationId: entityId }
			: { entityType, entityId };
	const raw = JSON.stringify({
		specversion: "1.0",
		id: crypto.randomUUID(),
		type: "aether.entitlement.updated",
		source: "omni.aether",
		time: new Date().toISOString(),
		data: { appId: "synapse", featureKey: "tier", version: 2, ...data },
	});

	const res = await webhook.handle(
		new Request("http://test/webhooks/billing", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-billing-signature": createHmac("sha256", WEBHOOK_SECRET)
					.update(raw)
					.digest("hex"),
			},
			body: raw,
		}),
	);
	expect(res.status).toBe(200);
};

interface ReadPath {
	/** The entity the read must cache under */
	entityType: "organization" | "user";
	entityId: string;
	/** Aether product the read asks for */
	appId?: string;
	/**
	 * Ids of the same entity a drifted read could wrongly key on, read after the
	 * first reads ran
	 */
	wrongIds: () => string[];
	/** Run the read once through its real entry point */
	read: () => Promise<void>;
}

/**
 * Prove a read path keys the provider cache on the id an entitlement event
 * clears, and that an event naming any wrong id leaves the entry in place
 */
const expectClearedOnlyByTheRightId = async ({
	entityType,
	entityId,
	appId = "synapse",
	wrongIds,
	read,
}: ReadPath) => {
	const key = `${entityType}:${entityId}:${appId}`;
	const clears = spyOn(aether, "invalidateCache");

	try {
		await read();
		await read();

		// The read cached under the right id, and the second read hit that entry
		expect(fetches[key]).toBe(1);
		const wrong = wrongIds();
		expect(wrong.length).toBeGreaterThan(0);
		for (const wrongId of wrong) {
			expect(wrongId).not.toBe(entityId);
			expect(fetches[`${entityType}:${wrongId}:${appId}`]).toBeUndefined();
		}

		// An event naming a wrong id clears a key the read never wrote
		for (const wrongId of wrong) await sendEventNaming(entityType, wrongId);
		await read();
		expect(fetches[key]).toBe(1);

		// The event naming the right id clears exactly the key the read wrote
		clears.mockClear();
		await sendEventNaming(entityType, entityId);
		expect(clears.mock.calls).toEqual([[entityType, entityId]]);

		await read();
		expect(fetches[key]).toBe(2);
	} finally {
		clears.mockRestore();
	}
};

/** Resolve a key through the gateway's key resolution route */
const resolveKey = async (raw: string) => {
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

/** Create a key row and return its raw secret */
const createKey = async (
	data: Omit<Partial<InsertApiKey>, "keyHash" | "keyHint">,
) => {
	const { raw, hash, hint } = generateApiKey();
	const key = await apiKeyFactory.create(ctx.db, {
		...data,
		keyHash: hash,
		keyHint: hint,
	});
	return { ...key, raw };
};

const orgWrongIds = (workspace: SelectWorkspace) => [
	workspace.id,
	workspace.slug,
];

describe("generated GraphQL reads key on the ids entitlement events clear", () => {
	test("usageBreakdown keys the user on their identity provider id", async () => {
		const user = await createUser();
		const today = new Date().toISOString().slice(0, 10);

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			wrongIds: () => [user.id],
			read: async () => {
				await graphqlAs(
					user,
					/* GraphQL */ `
						query Usage($startDate: String!, $endDate: String!) {
							usageBreakdown(startDate: $startDate, endDate: $endDate) {
								byDay { date }
							}
						}
					`,
					{ startDate: today, endDate: today },
				);
			},
		});
	});

	test("setProviderKey keys the user on their identity provider id", async () => {
		const user = await createUser();

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			wrongIds: () => [user.id],
			read: async () => {
				await graphqlAs(
					user,
					/* GraphQL */ `
						mutation Set($input: SetProviderKeyInput!) {
							setProviderKey(input: $input) { id }
						}
					`,
					{ input: { provider: "openai", key: "sk-test-provider-key" } },
				);
			},
		});
	});

	test("generateApiKey keys the workspace on its organization id", async () => {
		const user = await createUser();
		const workspace = await createWorkspace(user);

		await expectClearedOnlyByTheRightId({
			entityType: "organization",
			entityId: workspace.organizationId,
			wrongIds: () => orgWrongIds(workspace),
			read: async () => {
				await graphqlAs(
					user,
					/* GraphQL */ `
						mutation Generate($input: GenerateApiKeyInput!) {
							generateApiKey(input: $input) { apiKeyId }
						}
					`,
					{ input: { name: "key", mode: "byok", workspaceId: workspace.id } },
				);
			},
		});
	});

	test("addWorkspace keys the workspace on its organization id", async () => {
		const user = await createUser();
		const organizationId = crypto.randomUUID();
		members[organizationId] = [user.identityProviderId];
		const added: { id: string; slug: string }[] = [];

		await expectClearedOnlyByTheRightId({
			entityType: "organization",
			entityId: organizationId,
			// The row ids and slugs of the workspaces the reads added
			wrongIds: () => added.flatMap(({ id, slug }) => [id, slug]),
			read: async () => {
				const slug = `design-${added.length}`;

				const data = await graphqlAs(
					user,
					/* GraphQL */ `
						mutation Add($input: NewWorkspaceInput!) {
							addWorkspace(input: $input) { id }
						}
					`,
					{ input: { organizationId, name: slug, slug } },
				);
				added.push({ id: (data.addWorkspace as { id: string }).id, slug });
			},
		});
	});

	test("revokeApiKey's audit check keys the user on their identity provider id", async () => {
		const user = await createUser();
		const workspace = await createWorkspace(user);

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			wrongIds: () => [user.id],
			read: async () => {
				const key = await createKey({
					userId: user.id,
					organizationId: workspace.organizationId,
				});
				await withAudit("api_key.revoked", () =>
					graphqlAs(
						user,
						/* GraphQL */ `
							mutation Revoke($id: UUID!) {
								revokeApiKey(id: $id)
							}
						`,
						{ id: key.id },
					),
				);
			},
		});
	});

	test("removeWorkspace's audit check keys the workspace on its organization id", async () => {
		const user = await createUser();
		const first = await createWorkspace(user);
		const removed: SelectWorkspace[] = [];

		await expectClearedOnlyByTheRightId({
			entityType: "organization",
			entityId: first.organizationId,
			wrongIds: () => removed.flatMap(orgWrongIds),
			read: async () => {
				const workspace =
					removed.length === 0
						? first
						: await workspaceFactory.create(ctx.db, {
								organizationId: first.organizationId,
							});
				removed.push(workspace);

				await withAudit("workspace.deleted", () =>
					graphqlAs(
						user,
						/* GraphQL */ `
							mutation Remove($id: UUID!) {
								removeWorkspace(id: $id)
							}
						`,
						{ id: workspace.id },
					),
				);
			},
		});
	});
});

describe("route reads key on the ids entitlement events clear", () => {
	test("a workspace key resolves against its organization id", async () => {
		const user = await createUser();
		const workspace = await createWorkspace(user);
		const key = await createKey({
			userId: user.id,
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		});

		await expectClearedOnlyByTheRightId({
			entityType: "organization",
			entityId: workspace.organizationId,
			wrongIds: () => orgWrongIds(workspace),
			read: () => resolveKey(key.raw),
		});
	});

	test("a legacy key resolves against its owner's identity provider id", async () => {
		const user = await createUser();
		const key = await createKey({ userId: user.id });

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			wrongIds: () => [user.id],
			read: () => resolveKey(key.raw),
		});
	});

	test("a product key provisioned for a user resolves against their identity provider id", async () => {
		const user = await createUser();
		const scope = parseProductScope({
			appId: "facet",
			identityProviderId: user.identityProviderId,
		});
		if (!scope.ok || !scope.scope) throw new Error("scope did not parse");

		const key = await createKey({
			userId: user.id,
			mode: "managed",
			appId: scope.scope.appId,
			billingEntityType: scope.scope.billingEntity.entityType,
			billingEntityId: scope.scope.billingEntity.entityId,
		});

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			appId: "facet",
			wrongIds: () => [user.id],
			read: () => resolveKey(key.raw),
		});
	});

	test("provider key resolution checks BYOK against the identity provider id", async () => {
		const user = await createUser();

		await expectClearedOnlyByTheRightId({
			entityType: "user",
			entityId: user.identityProviderId,
			wrongIds: () => [user.id],
			read: async () => {
				const res = await resolveProviderKeysApp.handle(
					new Request("http://test/internal/resolve-provider-keys", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"x-gateway-secret": "test-gateway-secret",
						},
						body: JSON.stringify({
							identityProviderId: user.identityProviderId,
						}),
					}),
				);
				expect(res.status).toBe(200);
			},
		});
	});
});
