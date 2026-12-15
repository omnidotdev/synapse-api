import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import {
	CREATOR_ACCESS_OUTAGE_GRACE_MS,
	createKeyCreatorAccess,
} from "lib/authz/keyCreatorAccess";

const CREATOR = "idp-creator";
const ORG = "org-1";

/** A Warden stand-in whose answer each test sets */
const wardenStub = () => {
	let answer: boolean | Error = true;
	const checkPermission = mock(async () => {
		if (answer instanceof Error) throw answer;
		return answer;
	});
	return {
		authz: { checkPermission },
		checkPermission,
		answer: (next: boolean | Error) => {
			answer = next;
		},
	};
};

describe("createKeyCreatorAccess", () => {
	let warn: ReturnType<typeof spyOn>;
	let error: ReturnType<typeof spyOn>;

	beforeEach(() => {
		warn = spyOn(console, "warn").mockImplementation(() => {});
		error = spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		warn.mockRestore();
		error.mockRestore();
	});

	test("asks Warden about the creator's identity provider id and relation", async () => {
		const warden = wardenStub();
		const check = createKeyCreatorAccess({ authz: warden.authz, isProd: true });

		expect(await check(CREATOR, ORG, "admin")).toBe("allowed");
		expect(warden.checkPermission).toHaveBeenCalledWith(
			CREATOR,
			"organization",
			ORG,
			"admin",
		);
	});

	test("denies a creator who left or lost the role", async () => {
		const warden = wardenStub();
		const check = createKeyCreatorAccess({ authz: warden.authz, isProd: true });

		warden.answer(false);

		expect(await check(CREATOR, ORG, "admin")).toBe("denied");
	});

	test("honors a recent confirmation while Warden is down", async () => {
		const warden = wardenStub();
		let clock = 0;
		const check = createKeyCreatorAccess({
			authz: warden.authz,
			isProd: true,
			now: () => clock,
		});

		expect(await check(CREATOR, ORG, "admin")).toBe("allowed");

		warden.answer(new Error("warden down"));
		clock = CREATOR_ACCESS_OUTAGE_GRACE_MS;

		expect(await check(CREATOR, ORG, "admin")).toBe("allowed");
	});

	test("refuses once the outage outlasts the grace", async () => {
		const warden = wardenStub();
		let clock = 0;
		const check = createKeyCreatorAccess({
			authz: warden.authz,
			isProd: true,
			now: () => clock,
		});

		await check(CREATOR, ORG, "admin");

		warden.answer(new Error("warden down"));
		clock = CREATOR_ACCESS_OUTAGE_GRACE_MS + 1;

		expect(await check(CREATOR, ORG, "admin")).toBe("unavailable");
	});

	test("refuses during an outage with nothing confirmed", async () => {
		const warden = wardenStub();
		const check = createKeyCreatorAccess({ authz: warden.authz, isProd: true });

		warden.answer(new Error("warden down"));

		expect(await check(CREATOR, ORG, "admin")).toBe("unavailable");
	});

	test("a denial forgets the earlier confirmation, so an outage cannot revive it", async () => {
		const warden = wardenStub();
		const check = createKeyCreatorAccess({ authz: warden.authz, isProd: true });

		await check(CREATOR, ORG, "admin");
		warden.answer(false);
		await check(CREATOR, ORG, "admin");
		warden.answer(new Error("warden down"));

		expect(await check(CREATOR, ORG, "admin")).toBe("unavailable");
	});

	test("a confirmation covers only its own workspace and relation", async () => {
		const warden = wardenStub();
		const check = createKeyCreatorAccess({ authz: warden.authz, isProd: true });

		await check(CREATOR, ORG, "member");
		warden.answer(new Error("warden down"));

		expect(await check(CREATOR, ORG, "admin")).toBe("unavailable");
		expect(await check(CREATOR, "org-2", "member")).toBe("unavailable");
	});

	test("refuses in production without a Warden client", async () => {
		const check = createKeyCreatorAccess({ authz: null, isProd: true });

		expect(await check(CREATOR, ORG, "admin")).toBe("unavailable");
	});

	test("allows in development without a Warden client", async () => {
		const check = createKeyCreatorAccess({ authz: null, isProd: false });

		expect(await check(CREATOR, ORG, "admin")).toBe("allowed");
	});
});
