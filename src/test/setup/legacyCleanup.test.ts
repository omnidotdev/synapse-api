import { describe, expect, it } from "bun:test";

import { currentOwner, ownerLabels } from "./containerOwner";
import { CONTAINER_LABEL } from "./startPostgresContainer";

/**
 * The label checkouts that predate the owner labels clean up by: at startup
 * they list `docker ps -aq --filter label=synapse-api-test` and remove every match,
 * whoever ran it
 */
const OLDER_CLEANUP_LABEL = "synapse-api-test";

describe("older checkouts' cleanup", () => {
  it("never matches this run's container", () => {
    const labels = ownerLabels(CONTAINER_LABEL, currentOwner());

    expect(Object.keys(labels)).not.toContain(OLDER_CLEANUP_LABEL);
  });
});
