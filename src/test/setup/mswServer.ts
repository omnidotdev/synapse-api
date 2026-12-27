import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { AUTH_BASE_URL, GATEWAY_URL } from "lib/config/env.config";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";

export const TEST_USER_ID = "e5d5d4ce-1ee4-42c0-b223-7ad2173a4616";

/**
 * Default test user returned by mocked OIDC endpoint.
 * Use this constant for consistent test assertions.
 */
export const TEST_USER = {
  id: TEST_USER_ID,
  email: "test@example.com",
  name: "Test User",
} as const;

/**
 * Test key pair for JWT signing/verification.
 * Generated once and reused for all tests.
 */
const testKeyPair = await generateKeyPair("EdDSA");
const testPublicJwk = await exportJWK(testKeyPair.publicKey);
testPublicJwk.kid = "test-key-id";
testPublicJwk.use = "sig";
testPublicJwk.alg = "EdDSA";

/**
 * Generate a valid test JWT: a Gatekeeper access token minted for this API
 * (its audience, plus the userinfo one, and a `scope` claim) unless the claims
 * say otherwise
 */
export const generateTestToken = async (
  claims: { sub: string } & Record<string, unknown> = { sub: TEST_USER_ID },
): Promise<string> => {
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    aud: ["https://api.synapse.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
    azp: "synapse-test-client",
    scope: "openid profile email",
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "test-key-id" })
    .setIssuer(AUTH_BASE_URL)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(testKeyPair.privateKey);
};

/**
 * Pre-generated test token for convenience.
 */
export const TEST_TOKEN = await generateTestToken();

/**
 * Create a MSW server with mocked OIDC calls.
 */
export const mswServer = setupServer(
  // Mock JWKS endpoint for JWT verification (Gatekeeper serves `/jwks`)
  http.get(`${AUTH_BASE_URL}/jwks`, () => {
    return HttpResponse.json({
      keys: [testPublicJwk],
    });
  }),

  // Mock userinfo endpoint
  http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, async ({ request }) => {
    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";

    if (!token || token === "bad") {
      return HttpResponse.json({ error: "invalid_token" }, { status: 401 });
    }

    return HttpResponse.json({
      sub: TEST_USER.id,
      email: TEST_USER.email,
      name: TEST_USER.name,
    });
  }),

  // Mock gateway key-cache invalidation (revocations call it best-effort)
  http.post(
    `${GATEWAY_URL}/internal/invalidate-key`,
    () => new HttpResponse(null, { status: 204 }),
  ),
);
