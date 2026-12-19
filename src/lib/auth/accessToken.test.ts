import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { AuthenticationError } from "@omnidotdev/providers/auth";
import { QueryClient } from "@tanstack/query-core";
import { SignJWT, generateKeyPair } from "jose";

import { createSynapseTokenVerifier } from "./accessToken";

const ISSUER = "https://identity.omni.dev";
const USERINFO = `${ISSUER}/oauth2/userinfo`;
const API = "https://api.synapse.omni.dev";
const BEACON = "https://gateway.beacon.omni.dev";

const { privateKey, publicKey } = await generateKeyPair("EdDSA");

/** Sign a Gatekeeper-shaped JWT with the local test key */
const signJwt = (claims: Record<string, unknown>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA" })
    .setIssuer(ISSUER)
    .setSubject("user-1")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

const accessToken = (aud: string | string[]) =>
  signJwt({ aud, azp: "client-1", scope: "openid profile email" });

/** A fake userinfo endpoint that records every call */
const userinfo = (status = 200) => {
  const calls: string[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    calls.push(String(new Headers(init?.headers).get("authorization")));
    return new Response(
      JSON.stringify({ sub: "user-1", email: "user@example.com" }),
      { status },
    );
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
};

const verifierWith = (enforce: boolean, fetchFn: typeof fetch) =>
  createSynapseTokenVerifier({
    authBaseUrl: ISSUER,
    audiences: [API, BEACON],
    enforce,
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
    }),
    jwks: async () => publicKey,
    fetch: fetchFn,
  });

/** Run a verification expected to fail and return its error code */
const refusal = async (promise: Promise<unknown>) => {
  const err = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(AuthenticationError);
  return (err as AuthenticationError).code;
};

let warn: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  warn?.mockRestore();
  warn = undefined;
});

describe("createSynapseTokenVerifier (enforce)", () => {
  it("accepts a JWT minted for this API", async () => {
    const { fetchFn } = userinfo();
    const verifier = verifierWith(true, fetchFn);

    expect(
      (await verifier.verify(await accessToken([`${API}/`, USERINFO]))).email,
    ).toBe("user@example.com");
  });

  it("accepts beacon-app's session token", async () => {
    const { fetchFn } = userinfo();
    const verifier = verifierWith(true, fetchFn);

    expect(
      (await verifier.verify(await accessToken([BEACON, USERINFO]))).sub,
    ).toBe("user-1");
  });

  it("accepts an opaque token through userinfo", async () => {
    const { calls, fetchFn } = userinfo();
    const verifier = verifierWith(true, fetchFn);

    expect((await verifier.verify("opaque-token")).sub).toBe("user-1");
    expect(calls).toEqual(["Bearer opaque-token"]);
  });

  it("refuses another API's or an MCP server's JWT without calling userinfo", async () => {
    const { calls, fetchFn } = userinfo();
    const verifier = verifierWith(true, fetchFn);

    for (const aud of [
      ["https://api.keystone.omni.dev", USERINFO],
      ["https://mcp.runa.omni.dev/", USERINFO],
      [USERINFO],
    ]) {
      expect(await refusal(verifier.verify(await accessToken(aud)))).toBe(
        "INVALID_TOKEN_AUDIENCE",
      );
    }
    expect(calls.length).toBe(0);
  });

  it("refuses an ID token", async () => {
    const { calls, fetchFn } = userinfo();
    const verifier = verifierWith(true, fetchFn);
    const idToken = await signJwt({ aud: "synapse-client-id", nonce: "n" });

    expect(await refusal(verifier.verify(idToken))).toBe(
      "INVALID_TOKEN_AUDIENCE",
    );
    expect(calls.length).toBe(0);
  });

  it("reports a userinfo outage as unavailable, not a refusal", async () => {
    const { fetchFn } = userinfo(503);
    const verifier = verifierWith(true, fetchFn);

    expect(await refusal(verifier.verify("opaque-token"))).toBe(
      "USERINFO_UNAVAILABLE",
    );
  });

  it("refuses a token userinfo rejects", async () => {
    const { fetchFn } = userinfo(401);
    const verifier = verifierWith(true, fetchFn);

    expect(await refusal(verifier.verify(await accessToken(API)))).toBe(
      "USERINFO_REJECTED",
    );
  });
});

describe("createSynapseTokenVerifier (log)", () => {
  it("accepts another API's JWT and warns with its aud and azp", async () => {
    warn = spyOn(console, "warn").mockImplementation(() => {});
    const { fetchFn } = userinfo();
    const verifier = verifierWith(false, fetchFn);
    const token = await accessToken([
      "https://api.keystone.omni.dev",
      USERINFO,
    ]);

    expect((await verifier.verify(token)).sub).toBe("user-1");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("aud=https://api.keystone.omni.dev");
    expect(line).toContain("azp=client-1");
    expect(line).not.toContain(token);
  });

  it("still refuses an ID token", async () => {
    const { fetchFn } = userinfo();
    const verifier = verifierWith(false, fetchFn);
    const idToken = await signJwt({ aud: "synapse-client-id", nonce: "n" });

    expect(await refusal(verifier.verify(idToken))).toBe("NOT_AN_ACCESS_TOKEN");
  });

  it("still refuses a token signed by another key", async () => {
    const { fetchFn } = userinfo();
    const verifier = verifierWith(false, fetchFn);
    const other = await generateKeyPair("EdDSA");
    const forged = await new SignJWT({ aud: API, scope: "openid" })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(ISSUER)
      .setSubject("user-1")
      .setExpirationTime("5m")
      .sign(other.privateKey);

    expect(await refusal(verifier.verify(forged))).toBe("INVALID_TOKEN");
  });
});
