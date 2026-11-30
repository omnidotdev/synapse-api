/**
 * @file One-off deleted-account reconcile.
 *
 * Asks the IDP which active Synapse accounts no longer exist and, with
 * `--apply`, runs the account-deletion handler for each. Without `--apply` it
 * is a dry run that only prints what it would erase (counts and opaque
 * account ids, never personal data).
 *
 * Usage:
 *   bun src/scripts/idp/reconcileDeletedUsers.ts
 *   bun src/scripts/idp/reconcileDeletedUsers.ts --apply --expect=<id>,<id>
 */

import { AUTH_BASE_URL, USER_LOOKUP_SERVICE_KEY } from "lib/config/env.config";
import { pgPool } from "lib/db";
import {
  createIdpExistenceLookup,
  reconcileDeletedUsers,
} from "lib/idp/reconcile";

const apply = process.argv.includes("--apply");

// `--expect id1,id2` ties an apply to a reviewed dry run: nothing is erased
// unless the accounts found missing are exactly that set. A human runs this
// after reviewing the dry run, so the automatic share guard does not apply
const expectArg = process.argv.find((arg) => arg.startsWith("--expect="));
const expected = expectArg
  ? new Set(expectArg.slice("--expect=".length).split(",").filter(Boolean))
  : null;

if (apply && !expected) {
  console.error("--apply requires --expect=<ids from the reviewed dry run>");
  process.exit(1);
}

const guard = (_missing: number, _answered: number, missingIds: string[]) => {
  if (!expected) return true;
  const matches =
    missingIds.length === expected.size &&
    missingIds.every((id) => expected.has(id));
  if (!matches) {
    console.error("Missing accounts differ from --expect, nothing erased");
  }
  return matches;
};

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
      guardTripped: result.guardTripped,
      failedBatches: result.failedBatches,
      failedErasures: result.failedErasures,
    },
    null,
    2,
  ),
);

await pgPool.end();
process.exit(
  result.failedBatches > 0 || result.failedErasures > 0 || result.guardTripped
    ? 1
    : 0,
);
