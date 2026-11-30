/**
 * @file One-off deleted-account reconcile.
 *
 * Asks the IDP which active Synapse accounts no longer exist and, with
 * `--apply`, runs the account-deletion handler for each. Without `--apply` it
 * is a dry run that only prints what it would erase (counts and opaque
 * account ids, never personal data).
 *
 * Usage: bun src/scripts/idp/reconcileDeletedUsers.ts [--apply]
 */

import { AUTH_BASE_URL, USER_LOOKUP_SERVICE_KEY } from "lib/config/env.config";
import { pgPool } from "lib/db";
import {
  createIdpExistenceLookup,
  reconcileDeletedUsers,
} from "lib/idp/reconcile";

const apply = process.argv.includes("--apply");
// A human runs this after reviewing the dry run, so the automatic erasure
// guard does not apply
const guard = () => true;

if (!USER_LOOKUP_SERVICE_KEY || !AUTH_BASE_URL) {
  console.error("USER_LOOKUP_SERVICE_KEY and AUTH_BASE_URL are required");
  process.exit(1);
}

const result = await reconcileDeletedUsers({
  lookup: createIdpExistenceLookup({
    authBaseUrl: AUTH_BASE_URL,
    serviceKey: USER_LOOKUP_SERVICE_KEY,
  }),
  apply,
  guard,
});

console.info(
  JSON.stringify(
    {
      mode: apply ? "apply" : "dry-run",
      checked: result.checked,
      missingAccountIds: result.missing,
      leftoverAccountIds: result.leftovers,
      erased: result.erased,
      failedBatches: result.failedBatches,
      failedErasures: result.failedErasures,
    },
    null,
    2,
  ),
);

await pgPool.end();
process.exit(result.failedBatches > 0 || result.failedErasures > 0 ? 1 : 0);
