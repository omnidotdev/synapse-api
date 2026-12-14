import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { registerSchemas } from "@omnidotdev/providers/events";
import { SECURITY_HEADERS } from "@omnidotdev/providers/server";
import { trace } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { rateLimit } from "elysia-rate-limit";
import { useGrafast } from "grafast/envelop";
import { makeSchema } from "postgraphile";
import webhooks from "webhooks";

import accountExportRoute from "lib/accountExport/route";
import appConfig from "lib/config/app.config";
import {
  AUTHZ_API_URL,
  CORS_ALLOWED_ORIGINS,
  IGGY_HOST,
  IGGY_PASSWORD,
  IGGY_PORT,
  IGGY_USERNAME,
  PORT,
  VORTEX_API_KEY,
  VORTEX_API_URL,
  isDevEnv,
  isProdEnv,
} from "lib/config/env.config";
import graphilePreset from "lib/config/graphile.config";
import { dbPool, pgPool } from "lib/db";
import ensureDatabase from "lib/db/ensureDatabase";
import { closePublisher, initPublisher } from "lib/events/publisher";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import {
  armorPlugin,
  createAuthenticationPlugin,
  useSafeQueryErrors,
} from "lib/graphql/plugins";
import { startDeletedAccountReconcile } from "lib/idp/reconcileSchedule";
import { safeYogaLogger } from "lib/logging/logSafeError";
import organizationMiddleware from "lib/middleware/organization.middleware";
import {
  dailyUsageRoute,
  provisionKeyRoute,
  reportUsageRoute,
  resolveKeyRoute,
  resolveProviderKeysRoute,
  usageRoute,
} from "lib/routes";

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

// Authorization must be configured to boot in production. Refuse to start
// rather than silently skipping org/workspace authorization checks (fail closed)
if (!AUTHZ_API_URL) {
  if (isProdEnv) {
    throw new Error(
      "[AuthZ] AUTHZ_API_URL is required in production, refusing to boot with authorization disabled",
    );
  }

  console.warn(
    "[AuthZ] AUTHZ_API_URL is not set, authorization checks will be skipped (development only)",
  );
}

// ensure database exists before starting
await ensureDatabase();

// Build GraphQL schema from Postgraphile preset (includes custom plugins)
const { schema } = await makeSchema(graphilePreset);

// Initialize event publisher only when explicitly configured
// Skipping when IGGY_HOST is unset avoids a crash from the SDK's connection pool
// eagerly creating TCP sockets that emit unhandled 'error' events on failure
if (process.env.IGGY_HOST) {
  try {
    await initPublisher({
      host: IGGY_HOST,
      port: Number(IGGY_PORT),
      username: IGGY_USERNAME,
      password: IGGY_PASSWORD,
    });
  } catch (err) {
    console.warn(
      "[Events] Publisher init failed, events will be skipped:",
      err,
    );
  }
} else {
  console.warn("[Events] IGGY_HOST not configured, event publishing disabled");
}

// Register event schemas with Vortex
if (VORTEX_API_URL && VORTEX_API_KEY) {
  registerSchemas(VORTEX_API_URL, VORTEX_API_KEY, [
    {
      name: "synapse.provider.error",
      source: "omni.synapse",
      description: "AI provider returned an error",
    },
    {
      name: "synapse.provider.health_changed",
      source: "omni.synapse",
      description: "AI provider health status changed",
    },
    {
      name: "synapse.usage.threshold",
      source: "omni.synapse",
      description: "Usage threshold reached for an AI provider key",
    },
    {
      name: "synapse.workspace.created",
      source: "omni.synapse",
      description: "Workspace created",
    },
    {
      name: "synapse.workspace.updated",
      source: "omni.synapse",
      description: "Workspace updated",
    },
    {
      name: "synapse.workspace.deleted",
      source: "omni.synapse",
      description: "Workspace deleted",
    },
    {
      name: "synapse.preferences.updated",
      source: "omni.synapse",
      description: "User preferences updated",
    },
    {
      name: "synapse.usage.recorded",
      source: "omni.synapse",
      description: "Usage events recorded from the gateway",
    },
    {
      name: "synapse.entitlement.changed",
      source: "omni.synapse",
      description: "User entitlements changed via billing webhook",
    },
    {
      name: "synapse.api_key.created",
      source: "omni.synapse",
      description: "API key created",
    },
    {
      name: "synapse.api_key.revoked",
      source: "omni.synapse",
      description: "API key revoked",
    },
    {
      name: "synapse.provider_key.upserted",
      source: "omni.synapse",
      description: "Provider key created or updated",
    },
    {
      name: "synapse.provider_key.deleted",
      source: "omni.synapse",
      description: "Provider key deleted",
    },
  ]).catch((err) => {
    console.warn("[Events] Schema registration failed:", err);
  });
}

/**
 * Elysia server.
 */
const app = new Elysia({
  ...(isDevEnv && {
    serve: {
      // https://elysiajs.com/patterns/configuration#serve-tls
      // https://bun.sh/guides/http/tls
      // NB: Elysia (and Bun) trust the well-known CA list curated by Mozilla (https://wiki.mozilla.org/CA/Included_Certificates), but they can be customized here if needed (`tls.ca` option)
      tls: {
        certFile: "cert.pem",
        keyFile: "key.pem",
      },
    },
  }),
})
  // security headers
  .onAfterHandle(({ set }) => {
    Object.assign(set.headers, SECURITY_HEADERS);
  })
  .use(
    cors({
      origin: CORS_ALLOWED_ORIGINS!.split(","),
      methods: ["GET", "POST"],
    }),
  )
  // health check endpoint (before rate limiter)
  .get("/health", () => ({
    status: "ok",
    timestamp: Date.now(),
    service: appConfig.name,
    commit,
  }))
  // readiness endpoint (before rate limiter)
  .get("/ready", async ({ set }) => {
    try {
      await dbPool.execute(sql`SELECT 1`);

      return {
        status: "ready",
        database: "connected",
        timestamp: Date.now(),
      };
    } catch {
      set.status = 503;

      return {
        status: "not ready",
        database: "disconnected",
        timestamp: Date.now(),
      };
    }
  })
  // internal gateway routes (before rate limiter, authenticated by gateway secret)
  .use(resolveKeyRoute)
  .use(resolveProviderKeysRoute)
  .use(provisionKeyRoute)
  .use(reportUsageRoute)
  .use(dailyUsageRoute)
  .use(usageRoute)
  // Gatekeeper's account export (authenticated by its service key)
  .use(accountExportRoute)
  .use(webhooks)
  // organization-level authZ (safe no-op for non-org routes)
  .use(organizationMiddleware)
  // rate limiting (applies to external routes below)
  .use(
    rateLimit({
      max: 100,
      duration: 60_000,
    }),
  )
  .use(
    yoga({
      schema,
      context: createGraphqlContext,
      graphiql: isDevEnv,
      // Yoga logs the original of every error it masks, and a failed query's
      // carries its parameters (an API key's hash, a user's email and name)
      logging: safeYogaLogger,
      plugins: [
        ...armorPlugin,
        createAuthenticationPlugin(),
        // disable GraphQL schema introspection in production to mitigate reverse engineering
        isProdEnv && useDisableIntrospection(),
        // Before the trace records errors: a failed query's message carries
        // the query's parameters (an API key's hash, an encrypted provider key)
        useSafeQueryErrors(),
        // Record operation names and timing only: variables, results, the
        // document, and resolver args carry secrets (a new API key's raw
        // value) and personal data. The global provider is passed so spans
        // never fall back to the plugin's console exporter, which prints them
        // into the logs
        useOpenTelemetry(
          {
            variables: false,
            result: false,
            document: false,
            resolvers: false,
          },
          trace.getTracerProvider(),
        ),
        // parser and validation caches recommended for Grafast (https://grafast.org/grafast/servers#envelop)
        useParserCache(),
        useValidationCache(),
        useGrafast(),
      ],
    }),
  )
  .listen({ port: Number(PORT), hostname: "::" });

// Erase data of accounts whose deletion event never arrived
const stopDeletedAccountReconcile = startDeletedAccountReconcile();

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);

// biome-ignore lint/suspicious/noConsole: root logging
console.log(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log(`[Server] Received ${signal}, shutting down gracefully...`);

  // Stop accepting new connections
  app.stop();

  // Stop the periodic deleted-account reconcile
  stopDeletedAccountReconcile();

  // Close database pool
  await pgPool.end();

  // Close event publisher
  closePublisher();

  // biome-ignore lint/suspicious/noConsole: shutdown logging
  console.log("[Server] Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
