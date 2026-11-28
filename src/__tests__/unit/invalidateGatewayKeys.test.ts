import { describe, expect, test } from "bun:test";

import {
  invalidateGatewayKeys,
  resolveGatewayTargets,
} from "lib/gateway/invalidateKeys";

type Call = { url: string; init: RequestInit };

/** Record every gateway call and answer with the given status */
const recordingFetch = (status = 204) => {
  const calls: Call[] = [];

  const fetchFn = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status });
  }) as typeof fetch;

  return { calls, fetchFn };
};

const singleHost = async () => [{ address: "10.0.0.5", family: 4 }];

describe("resolveGatewayTargets", () => {
  test("fans an http hostname out to every resolved address", async () => {
    const targets = await resolveGatewayTargets(
      "http://synapse-headless:3000",
      async () => [
        { address: "10.0.0.1", family: 4 },
        { address: "10.0.0.2", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    );

    expect(targets).toEqual(["http://10.0.0.1:3000/", "http://10.0.0.2:3000/"]);
  });

  test("brackets IPv6 addresses", async () => {
    const targets = await resolveGatewayTargets(
      "http://synapse:3000",
      async () => [{ address: "fd00::1", family: 6 }],
    );

    expect(targets).toEqual(["http://[fd00::1]:3000/"]);
  });

  test("uses https URLs as-is so TLS keeps its hostname", async () => {
    let looked = false;
    const targets = await resolveGatewayTargets(
      "https://gateway.example.com",
      async () => {
        looked = true;
        return [{ address: "10.0.0.1", family: 4 }];
      },
    );

    expect(targets).toEqual(["https://gateway.example.com"]);
    expect(looked).toBe(false);
  });

  test("falls back to the configured URL when the lookup fails", async () => {
    const targets = await resolveGatewayTargets(
      "http://synapse:3000",
      async () => {
        throw new Error("ENOTFOUND");
      },
    );

    expect(targets).toEqual(["http://synapse:3000"]);
  });
});

describe("invalidateGatewayKeys", () => {
  test("posts each key hash to every replica with the gateway secret", async () => {
    const { calls, fetchFn } = recordingFetch();

    const result = await invalidateGatewayKeys(["hash-a", "hash-b"], {
      gatewayUrl: "http://synapse:3000",
      gatewaySecret: "s3cret",
      fetch: fetchFn,
      lookup: async () => [
        { address: "10.0.0.1", family: 4 },
        { address: "10.0.0.2", family: 4 },
      ],
    });

    expect(result).toEqual({ targets: 2, attempted: 4, failed: 0 });
    expect(calls.map((c) => c.url).sort()).toEqual([
      "http://10.0.0.1:3000/internal/invalidate-key",
      "http://10.0.0.1:3000/internal/invalidate-key",
      "http://10.0.0.2:3000/internal/invalidate-key",
      "http://10.0.0.2:3000/internal/invalidate-key",
    ]);

    for (const call of calls) {
      expect(call.init.method).toBe("POST");
      expect(
        (call.init.headers as Record<string, string>)["x-gateway-secret"],
      ).toBe("s3cret");
    }

    const bodies = calls.map((c) => JSON.parse(String(c.init.body)).keyHash);
    expect(bodies.sort()).toEqual(["hash-a", "hash-a", "hash-b", "hash-b"]);
  });

  test("dedupes hashes and skips empty input", async () => {
    const { calls, fetchFn } = recordingFetch();

    await invalidateGatewayKeys(["hash-a", "hash-a", ""], {
      gatewayUrl: "http://synapse:3000",
      gatewaySecret: "s3cret",
      fetch: fetchFn,
      lookup: singleHost,
    });

    expect(calls).toHaveLength(1);

    const empty = await invalidateGatewayKeys([], {
      gatewayUrl: "http://synapse:3000",
      gatewaySecret: "s3cret",
      fetch: fetchFn,
      lookup: singleHost,
    });

    expect(empty.attempted).toBe(0);
    expect(calls).toHaveLength(1);
  });

  test("is a no-op when the gateway URL is not configured", async () => {
    const { calls, fetchFn } = recordingFetch();

    const result = await invalidateGatewayKeys(["hash-a"], {
      gatewayUrl: undefined,
      gatewaySecret: "s3cret",
      fetch: fetchFn,
    });

    expect(result).toEqual({ targets: 0, attempted: 0, failed: 0 });
    expect(calls).toHaveLength(0);
  });

  test("never throws when the gateway rejects or is unreachable", async () => {
    const rejected = recordingFetch(401);

    const unauthorized = await invalidateGatewayKeys(["hash-a"], {
      gatewayUrl: "http://synapse:3000",
      gatewaySecret: "wrong",
      fetch: rejected.fetchFn,
      lookup: singleHost,
    });

    expect(unauthorized).toEqual({ targets: 1, attempted: 1, failed: 1 });

    const unreachable = await invalidateGatewayKeys(["hash-a"], {
      gatewayUrl: "http://synapse:3000",
      gatewaySecret: "s3cret",
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
      lookup: singleHost,
    });

    expect(unreachable).toEqual({ targets: 1, attempted: 1, failed: 1 });
  });
});
