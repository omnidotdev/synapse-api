/**
 * Environment variables.
 */
export const {
  NODE_ENV,
  PORT = 4000,
  // https://stackoverflow.com/a/68578294
  HOST = "0.0.0.0",
  DATABASE_URL,
  AUTH_BASE_URL = "https://localhost:8000",
  /**
   * Accepted `aud` of Gatekeeper JWT access tokens on the user routes,
   * comma-separated (see `authAudiences`)
   */
  AUTH_AUDIENCE,
  /**
   * `log` (default) still accepts a JWT refused for its audience and logs it;
   * `enforce` refuses it
   */
  AUTH_AUDIENCE_MODE,
  GRAPHQL_MAX_COMPLEXITY_COST,
  CORS_ALLOWED_ORIGINS = "http://localhost:3000",
  /** Secret for verifying auth webhook signatures */
  AUTH_WEBHOOK_SECRET,
  /** Secret for verifying billing webhook signatures */
  BILLING_WEBHOOK_SECRET,
  /** Billing/entitlements service base URL */
  BILLING_BASE_URL,
  /** Service API key for authenticating with Aether */
  BILLING_SERVICE_API_KEY,
  /** Authorization PDP API URL */
  AUTHZ_API_URL,
  /** Service key Warden requires on PDP checks */
  AUTHZ_SERVICE_KEY,
  /** Enable authorization checks */

  /** Protect GraphQL routes (require authentication) */
  PROTECT_ROUTES,
  /** Secret key for encrypting provider API keys at rest */
  ENCRYPTION_KEY,
  /** Shared secret for authenticating gateway-to-API internal requests */
  GATEWAY_SECRET,
  /**
   * Gateway base URL for internal calls (evicting revoked keys from its key
   * cache). A headless Service hostname reaches every replica
   */
  GATEWAY_URL,
  /** Iggy streaming host */
  IGGY_HOST = "localhost",
  /** Iggy streaming TCP port */
  IGGY_PORT = "8090",
  /** Iggy username */
  IGGY_USERNAME = "iggy",
  /** Iggy password */
  IGGY_PASSWORD = "iggy",
  /** Vortex event streaming API URL */
  VORTEX_API_URL,
  /** Vortex event streaming API key */
  VORTEX_API_KEY,
  /** Auth base URL for vault key proxying */
  AUTH_URL,
  /** Service key for authenticating with Auth */
  AUTH_SERVICE_KEY,
  /**
   * Service key for the IDP's batch account-existence check, used by the
   * deleted-account reconcile
   */
  USER_LOOKUP_SERVICE_KEY,
} = process.env;

/**
 * Bearer key Gatekeeper presents to GET /account-export/:userId to collect a
 * person's Synapse data for their "Download your data" archive. Read at
 * request time, never cached. Unset or blank = the endpoint answers 503 and
 * refuses every call
 */
export const accountExportServiceKey = (): string | undefined =>
  process.env.ACCOUNT_EXPORT_SERVICE_KEY;

/**
 * Audiences a Gatekeeper JWT access token must name on the user routes:
 * this API's own, plus Beacon's gateway, because beacon-app manages a member's
 * provider keys through this API with its own session token (minted for
 * https://gateway.beacon.omni.dev). Synapse's own web sessions use opaque
 * tokens, checked by userinfo
 */
export const authAudiences = (
  AUTH_AUDIENCE?.trim() ||
  "https://api.synapse.omni.dev,https://gateway.beacon.omni.dev"
)
  .split(",")
  .map((audience) => audience.trim().replace(/\/+$/, ""))
  .filter(Boolean);

/** Whether a JWT refused for its audience is refused (`enforce`) or logged */
const audienceMode = AUTH_AUDIENCE_MODE?.trim().toLowerCase() || "log";

export const enforceAuthAudience = audienceMode === "enforce";

if (!["log", "enforce"].includes(audienceMode)) {
  console.warn(
    `AUTH_AUDIENCE_MODE "${AUTH_AUDIENCE_MODE}" not recognized, using log`,
  );
}

export const isDevEnv = NODE_ENV === "development",
  isProdEnv = NODE_ENV === "production",
  protectRoutes = PROTECT_ROUTES !== "false";

// Required env var validation
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
if (!ENCRYPTION_KEY) throw new Error("ENCRYPTION_KEY is required");
if (!GATEWAY_SECRET) throw new Error("GATEWAY_SECRET is required");

// Startup warnings for optional integrations
if (!BILLING_BASE_URL)
  console.warn("BILLING_BASE_URL not set, billing disabled");
if (!AUTHZ_API_URL)
  console.warn("AUTHZ_API_URL not set, authorization disabled");
if (AUTHZ_API_URL && !AUTHZ_SERVICE_KEY)
  console.warn(
    "AUTHZ_SERVICE_KEY not set, workspace authorization checks will be denied",
  );
if (!VORTEX_API_URL)
  console.warn("VORTEX_API_URL not set, event streaming disabled");
if (!GATEWAY_URL)
  console.warn(
    "GATEWAY_URL not set, revoked keys stay usable until the gateway key cache expires",
  );
if (!AUTH_URL) console.warn("AUTH_URL not set, vault key proxying disabled");
if (!accountExportServiceKey()?.trim())
  console.warn(
    "ACCOUNT_EXPORT_SERVICE_KEY not set, account data export disabled",
  );
if (!USER_LOOKUP_SERVICE_KEY)
  console.warn(
    "USER_LOOKUP_SERVICE_KEY not set, deleted-account reconcile disabled",
  );
