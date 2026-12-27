import { Pool } from "pg";

import describeError from "lib/logging/describeError";

/**
 * Postgres database pool.
 * Read DATABASE_URL from `process.env` directly so the pool reflects
 * the value set by the test preload (which runs after env.config evaluates).
 * @see https://node-postgres.com/apis/pool
 */
const pgPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Send TCP keepalive probes so a network blip that silently severs an idle
  // connection is detected by the OS and the dead socket evicted, instead of
  // being handed to the next request and surfacing as "Connection terminated
  // unexpectedly". Without this a brief pod-to-pod blip lingers for minutes as
  // stale connections are reused before they age out
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// An idle pooled client can still error after checkout (backend restart, network
// partition). node-postgres emits these on the pool itself; with no listener the
// error is thrown and crashes the process. Log and swallow so a transient DB
// connectivity blip degrades gracefully instead of taking the whole API down
pgPool.on("error", (err) => {
  console.warn("pg pool idle client error:", describeError(err));
});

export default pgPool;
