import ms from "ms";

import { AUTH_BASE_URL, USER_LOOKUP_SERVICE_KEY } from "lib/config/env.config";
import { pgPool } from "lib/db";
import {
  createIdpExistenceLookup,
  reconcileDeletedUsers,
} from "lib/idp/reconcile";

/** How often the deleted-account reconcile runs */
const INTERVAL_MS = ms("6h");
/** Delay before the first run, so a rollout settles first */
const FIRST_RUN_DELAY_MS = ms("10m");
/** Advisory lock id so only one replica runs a pass at a time */
const LOCK_KEY = 0x5e1e7ed;

/**
 * Run one reconcile pass if no other replica holds the lock. The lock is a
 * session-level advisory lock held on one pooled connection for the pass
 */
const runExclusive = async (run: () => Promise<unknown>): Promise<void> => {
  const client = await pgPool.connect();
  let releaseError: Error | undefined;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock($1) as locked",
      [LOCK_KEY],
    );
    if (!rows[0]?.locked) return;
    try {
      await run();
    } finally {
      await client
        .query("select pg_advisory_unlock($1)", [LOCK_KEY])
        .catch((err: Error) => {
          // Destroy the connection rather than return it holding the lock
          releaseError = err;
        });
    }
  } finally {
    client.release(releaseError);
  }
};

/**
 * Start the periodic deleted-account reconcile (in-process). Disabled when
 * the IDP lookup service key is unset
 */
export const startDeletedAccountReconcile = (): (() => void) => {
  if (!USER_LOOKUP_SERVICE_KEY || !AUTH_BASE_URL) return () => {};

  const lookup = createIdpExistenceLookup({
    authBaseUrl: AUTH_BASE_URL,
    serviceKey: USER_LOOKUP_SERVICE_KEY,
  });

  const pass = () =>
    runExclusive(() => reconcileDeletedUsers({ lookup, apply: true })).catch(
      (err) =>
        console.error(
          "[reconcile] pass failed:",
          err instanceof Error
            ? `${err.name}${"code" in err ? `: ${String((err as { code: unknown }).code)}` : ""}`
            : "unknown error",
        ),
    );

  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void pass();
    interval = setInterval(() => void pass(), INTERVAL_MS);
  }, FIRST_RUN_DELAY_MS);

  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
};
