// TODO: Switch back to testcontainers once Bun compatibility is confirmed
// @see https://github.com/testcontainers/testcontainers-node/issues/807
// The issue is marked resolved but still hangs with Bun as of testcontainers v11.11.0

import {
  DOCKER_TIMEOUT_MS,
  currentOwner,
  describeDockerFailure,
  ownerLabels,
  startReaper,
  sweepOrphanedContainers,
} from "./containerOwner";
import {
  POSTGRES_CONTAINER_PORT,
  PUBLISH_POSTGRES_ON_LOOPBACK,
  assertContainerRunning,
  isContainerRunning,
  readPublishedPort,
} from "./containerPort";

import type { SweepDeps } from "./containerOwner";

/**
 * Label key on this repo's test containers. Its value is the owning test
 * process's pid, and labels beside it (`.host`, `.pidns`, `.boot-id`) say
 * where that pid lives (see containerOwner), so the orphan cleanup removes
 * only containers whose run has verifiably exited, never a concurrent run's
 * live database.
 *
 * Checkouts that predate the owner labels removed EVERY container labeled
 * `synapse-api-test` at startup, whoever ran it. This key deliberately differs
 * from that one, so a run still on that code never matches, and never
 * removes, this run's container
 */
export const CONTAINER_LABEL = "synapse-api.test-db";
const POSTGRES_IMAGE = "postgres:16-alpine";
const POSTGRES_USER = "test";
const POSTGRES_PASSWORD = "test";
const POSTGRES_DB = "synapse_api_test";
/**
 * Unique per run: a pid alone repeats across pid namespaces and machines
 * sharing one Docker daemon, so a random suffix keeps one run's name from ever
 * matching another's live database. Removal goes by the container ID that
 * `docker run -d` prints, except when docker run fails, before an ID exists
 */
const CONTAINER_NAME = `synapse-api-test-postgres-${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

/**
 * How long `docker run` may take. Longer than other docker commands, since
 * the first run on a machine pulls the image
 */
const DOCKER_RUN_TIMEOUT_MS = 300_000;

/** How long one readiness probe may take before it counts as failed */
const READINESS_PROBE_TIMEOUT_MS = 10_000;

/** Remove a container by ID or by this run's unique name, bounded */
const removeContainer = (idOrName: string): void => {
  Bun.spawnSync({
    cmd: ["docker", "rm", "-f", idOrName],
    timeout: DOCKER_TIMEOUT_MS,
  });
};

interface PostgresContainer {
  getConnectionUri: () => string;
  stop: () => Promise<void>;
}

let container: PostgresContainer | null = null;

/**
 * Wait for PostgreSQL to be ready to accept connections.
 * Uses pg_isready first, then verifies with an actual query. Both run inside
 * this run's container, by ID, and go over TCP: the image's entrypoint first
 * runs a socket-only server to initialize the database, then restarts it, so
 * a socket check can pass before the server the tests connect to is up. A
 * container that exits fails the wait at once instead of timing out
 */
const waitForPostgres = async (
  containerId: string,
  // initdb alone can take tens of seconds on a loaded machine (several suites
  // starting containers at once), so allow well beyond a quiet start
  timeoutMs = 120_000,
): Promise<void> => {
  const startTime = Date.now();

  const check = (cmd: string[]): boolean =>
    Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerId,
        ...cmd,
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        String(POSTGRES_CONTAINER_PORT),
      ],
      timeout: READINESS_PROBE_TIMEOUT_MS,
    }).exitCode === 0;

  // Wait for pg_isready, then verify with an actual query
  for (const cmd of [["pg_isready"], ["psql", "-c", "SELECT 1"]]) {
    while (!check(cmd)) {
      assertContainerRunning(containerId);
      if (Date.now() - startTime >= timeoutMs) {
        throw new Error(`PostgreSQL not ready after ${timeoutMs}ms`);
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};

/**
 * Clean up this repo's test containers left behind by runs that have exited.
 * Only containers that have exited or died, ones past their expires-at label,
 * and running ones whose owner is verifiably gone (started on this host, in
 * this pid namespace, since this boot, by a pid no longer running), are
 * removed, so concurrent runs keep their databases even when they share the
 * Docker daemon from another machine or pid namespace (see containerOwner).
 * Returns the IDs `docker rm` reported removing
 */
export const cleanupOrphanedContainers = async (
  deps: SweepDeps = {},
): Promise<string[]> => {
  try {
    const removed = sweepOrphanedContainers(CONTAINER_LABEL, deps);

    if (removed.length > 0) {
      console.log(`[preload] Removed ${removed.length} orphaned container(s)`);
    }

    return removed;
  } catch {
    // Ignore errors - cleanup is best-effort
    return [];
  }
};

/**
 * Start a PostgreSQL container for testing using Docker directly. Postgres is
 * published on a loopback port Docker picks (see containerPort), and the run
 * connects only to the port Docker reports for this container's ID
 */
export const startPostgresContainer = async (): Promise<PostgresContainer> => {
  const startResult = Bun.spawnSync({
    cmd: [
      "docker",
      "run",
      "-d",
      "--name",
      CONTAINER_NAME,
      ...Object.entries(ownerLabels(CONTAINER_LABEL, currentOwner())).flatMap(
        ([key, value]) => ["--label", `${key}=${value}`],
      ),
      "-p",
      PUBLISH_POSTGRES_ON_LOOPBACK,
      "-e",
      `POSTGRES_USER=${POSTGRES_USER}`,
      "-e",
      `POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
      "-e",
      `POSTGRES_DB=${POSTGRES_DB}`,
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      POSTGRES_IMAGE,
    ],
    timeout: DOCKER_RUN_TIMEOUT_MS,
  });

  // The ID `docker run -d` printed names exactly this run's container, so
  // teardown never touches another run's database
  const containerId = startResult.stdout.toString().trim();
  if (startResult.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(containerId)) {
    // A failed or timed-out `docker run -d` can still leave the container
    // behind (stuck in `created`, which the orphan cleanup only removes once
    // it expires). The name is unique to this run, so removing by it is safe
    removeContainer(CONTAINER_NAME);
    throw new Error(
      `Failed to start PostgreSQL container: docker run ${describeDockerFailure(startResult, DOCKER_RUN_TIMEOUT_MS)}`,
    );
  }

  // Reaper: remove the container once this process exits, however it exits
  startReaper(containerId);

  // Tracked before the port read and the wait, so a start that never becomes
  // ready is still torn down
  let connectionUri = "";
  container = {
    getConnectionUri: () => connectionUri,
    stop: async () => {
      removeContainer(containerId);
    },
  };

  const port = readPublishedPort(containerId);
  connectionUri = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${port}/${POSTGRES_DB}`;

  await waitForPostgres(containerId);

  // Still this run's container, still on the port Docker reported for it
  if (
    !isContainerRunning(containerId) ||
    readPublishedPort(containerId) !== port
  ) {
    throw new Error(`Test database container ${containerId} did not stay up`);
  }

  return container;
};

/**
 * Get the running container instance.
 */
export const getContainer = (): PostgresContainer | null => container;

/**
 * Stop the PostgreSQL container.
 */
export const stopPostgresContainer = async (): Promise<void> => {
  if (container) {
    await container.stop();
    container = null;
  }
};
