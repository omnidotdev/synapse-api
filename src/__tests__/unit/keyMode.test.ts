import { describe, expect, test } from "bun:test";

import { decideKeyMode } from "lib/billing/keyMode";

import type { EntitlementsResponse } from "@omnidotdev/providers/billing";

const onTier = (tier: string): EntitlementsResponse =>
	({
		entitlements: [{ featureKey: "tier", value: tier }],
	}) as unknown as EntitlementsResponse;

describe("decideKeyMode", () => {
	test("a BYOK key is always allowed, even with billing down", () => {
		expect(decideKeyMode("byok", null)).toEqual({ ok: true, mode: "byok" });
		expect(decideKeyMode("byok", onTier("free"))).toEqual({
			ok: true,
			mode: "byok",
		});
	});

	test.each(["pro", "team"])("a %s workspace may create a credit-billed key", (tier) => {
		expect(decideKeyMode("managed", onTier(tier))).toEqual({
			ok: true,
			mode: "managed",
		});
	});

	test("a free workspace may not create a credit-billed key", () => {
		const decision = decideKeyMode("managed", onTier("free"));
		expect(decision.ok).toBe(false);
		expect(decision.ok === false && decision.code).toBe("FORBIDDEN");
	});

	test("a workspace with no tier at all may not create one", () => {
		const decision = decideKeyMode("managed", {
			entitlements: [],
		} as unknown as EntitlementsResponse);
		expect(decision.ok === false && decision.code).toBe("FORBIDDEN");
	});

	test("refuses a credit-billed key while billing is unreachable", () => {
		const decision = decideKeyMode("managed", null);
		expect(decision.ok === false && decision.code).toBe("SERVICE_UNAVAILABLE");
	});

	test("rejects any other mode", () => {
		for (const mode of ["manual", "MANAGED", "", "byok "]) {
			const decision = decideKeyMode(mode, onTier("team"));
			expect(decision.ok === false && decision.code).toBe("BAD_USER_INPUT");
		}
	});
});
