import { describe, expect, it } from "bun:test";

import {
  LAST_KNOWN_MAX_AGE_MS,
  forget,
  resolveEntitlements,
} from "./lastKnownEntitlements";

import type {
  EntitlementsResponse,
  EntitlementsResult,
} from "@omnidotdev/providers/billing";

const tier = (value: string) =>
  ({
    entitlements: [{ featureKey: "tier", value }],
  }) as unknown as EntitlementsResponse;

/** A provider that replays the given answers in order */
const providerAnswering = (...answers: (EntitlementsResult | Error)[]) => ({
  getEntitlementsResult: async () => {
    const answer = answers.shift();
    if (!answer) throw new Error("no answer scripted");
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

const success = (value: string): EntitlementsResult => ({
  status: "success",
  data: tier(value),
});
const outage: EntitlementsResult = { status: "unavailable", error: "503" };

describe("resolveEntitlements", () => {
  it("keeps the last paid answer through an outage under an hour old", async () => {
    const entityId = crypto.randomUUID();
    const provider = providerAnswering(success("pro"), outage, new Error("x"));
    let clock = 1_000;
    const now = () => clock;

    await resolveEntitlements(
      provider,
      "organization",
      entityId,
      "synapse",
      now,
    );

    clock += LAST_KNOWN_MAX_AGE_MS - 1;
    expect(
      await resolveEntitlements(
        provider,
        "organization",
        entityId,
        "synapse",
        now,
      ),
    ).toEqual(tier("pro"));
    expect(
      await resolveEntitlements(
        provider,
        "organization",
        entityId,
        "synapse",
        now,
      ),
    ).toEqual(tier("pro"));
  });

  it("falls to free when the last answer is an hour old or more", async () => {
    const entityId = crypto.randomUUID();
    const provider = providerAnswering(success("pro"), outage);
    let clock = 1_000;
    const now = () => clock;

    await resolveEntitlements(
      provider,
      "organization",
      entityId,
      "synapse",
      now,
    );

    clock += LAST_KNOWN_MAX_AGE_MS;
    expect(
      await resolveEntitlements(
        provider,
        "organization",
        entityId,
        "synapse",
        now,
      ),
    ).toBeNull();
  });

  it("replaces the remembered answer on every definite answer", async () => {
    const entityId = crypto.randomUUID();
    const provider = providerAnswering(
      success("team"),
      success("free"),
      outage,
      success("pro"),
      { status: "not_found" },
      outage,
    );

    const resolve = () =>
      resolveEntitlements(provider, "organization", entityId, "synapse");

    await resolve();
    expect(await resolve()).toEqual(tier("free"));
    expect(await resolve()).toEqual(tier("free"));
    await resolve();
    // No billing account is a definite free answer, so the outage after it
    // never revives the earlier paid tier
    expect(await resolve()).toBeNull();
    expect(await resolve()).toBeNull();
  });

  it("never shares an answer between entities or products", async () => {
    const entityId = crypto.randomUUID();

    await resolveEntitlements(
      providerAnswering(success("pro")),
      "organization",
      entityId,
      "synapse",
    );

    const down = providerAnswering(outage, outage);
    expect(
      await resolveEntitlements(down, "user", entityId, "synapse"),
    ).toBeNull();
    expect(
      await resolveEntitlements(down, "organization", entityId, "facet"),
    ).toBeNull();
  });

  it("forgets an entity's answers when its entitlements change", async () => {
    const entityId = crypto.randomUUID();
    const provider = providerAnswering(success("pro"), outage);

    await resolveEntitlements(provider, "organization", entityId, "synapse");

    // A change webhook arrived, then Aether went down: no old tier is served
    forget("organization", entityId);
    expect(
      await resolveEntitlements(provider, "organization", entityId, "synapse"),
    ).toBeNull();
  });
});
