import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import ts from "typescript";

import {
  entitlementCacheTarget,
  identityProviderUserIdOf,
  organizationIdOf,
  userEntitlementCacheTarget,
} from "lib/billing/billingAccounts";

import type { SelectUser, SelectWorkspace } from "lib/db/schema";
import type logAuditEvent from "lib/logging/logAuditEvent";

/**
 * A billing entity's id is branded (`IdentityProviderUserId`,
 * `OrganizationId`) and minted only from the field that holds it, so the
 * right entity type with the wrong id (a local user id, a workspace slug or
 * row id) fails to compile instead of caching under a key no entitlement
 * event clears. This file holds the wrong-id calls behind `@ts-expect-error`
 * (so `tsc` fails if any of them starts compiling) and runs the compiler on
 * itself, so `bun test` fails too
 */

/** The tenant an audit log entry checks entitlements for */
type AuditTenant = Parameters<typeof logAuditEvent>[0];

/** Calls that key a billing entity on the wrong id. Never run, only compiled */
const wrongIdCalls = (user: SelectUser, workspace: SelectWorkspace) => {
  // @ts-expect-error a local user row id is not an identity provider id
  userEntitlementCacheTarget(user.id);
  // @ts-expect-error an unbranded string skips the constructor
  userEntitlementCacheTarget(user.identityProviderId);
  // @ts-expect-error a workspace slug is not an organization id
  entitlementCacheTarget(workspace.slug);
  // @ts-expect-error a workspace row id is not an organization id
  entitlementCacheTarget(workspace.id);
  // @ts-expect-error an unbranded string skips the constructor
  entitlementCacheTarget(workspace.organizationId);
  // @ts-expect-error a user's id cannot key a workspace
  entitlementCacheTarget(identityProviderUserIdOf(user));
  // @ts-expect-error a workspace's id cannot key a user
  userEntitlementCacheTarget(organizationIdOf(workspace));
  // @ts-expect-error the constructor reads only the identity provider id
  identityProviderUserIdOf({ id: user.id });
  // @ts-expect-error the constructor reads only the organization id
  organizationIdOf({ slug: workspace.slug });

  const userTenant: AuditTenant = {
    // @ts-expect-error an audit check keys a user on their identity provider id
    userIdpId: user.id,
  };
  const workspaceTenant: AuditTenant = {
    // @ts-expect-error an audit check keys a workspace on its organization id
    organizationId: workspace.slug,
  };

  return [userTenant, workspaceTenant];
};

/** The same entities keyed on the right ids, which must keep compiling */
const rightIdCalls = (user: SelectUser, workspace: SelectWorkspace) => [
  userEntitlementCacheTarget(identityProviderUserIdOf(user)),
  entitlementCacheTarget(organizationIdOf(workspace)),
];

// Referenced so the unused-locals check keeps both fixtures
void wrongIdCalls;
void rightIdCalls;

const SELF = resolve(import.meta.path);
const TSCONFIG = join(import.meta.dir, "../../../tsconfig.json");
const DIRECTIVE = "// @ts-expect-error";

/**
 * Typecheck this file under the repo's tsconfig with its source replaced
 * @returns This file's diagnostics, by 1-based line
 */
const typecheck = (source: string): { line: number; message: string }[] => {
  const config = ts.getParsedCommandLineOfConfigFile(TSCONFIG, undefined, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      );
    },
  });
  if (!config) throw new Error("tsconfig.json did not parse");

  const options = { ...config.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, ...rest) =>
    resolve(fileName) === SELF
      ? ts.createSourceFile(fileName, source, languageVersion)
      : readSource(fileName, languageVersion, ...rest);

  const program = ts.createProgram({ rootNames: [SELF], options, host });

  return ts
    .getPreEmitDiagnostics(program)
    .flatMap(({ file, start, messageText }) =>
      file && resolve(file.fileName) === SELF
        ? [
            {
              line: file.getLineAndCharacterOfPosition(start ?? 0).line + 1,
              message: ts.flattenDiagnosticMessageText(messageText, "\n"),
            },
          ]
        : [],
    );
};

describe("billing entity ids are branded", () => {
  const source = readFileSync(SELF, "utf-8");
  const lines = source.split("\n");

  /** The line each `@ts-expect-error` guards, 1-based */
  const guardedLines = lines.flatMap((line, index) =>
    line.trim().startsWith(DIRECTIVE) ? [index + 2] : [],
  );

  test("every wrong-id call is guarded", () => {
    // Guards against the fixture going blind (a deleted or moved case)
    expect(guardedLines).toHaveLength(11);
  });

  test("the file typechecks, so every guarded call is still rejected", () => {
    // An unused `@ts-expect-error` is itself an error, so a wrong-id call
    // that starts compiling fails here
    expect(typecheck(source)).toEqual([]);
  });

  test("without the guards, exactly the wrong-id calls fail", () => {
    const unguarded = source.replaceAll(DIRECTIVE, "// expect-error");
    const failing = [...new Set(typecheck(unguarded).map(({ line }) => line))];

    expect(failing.sort((a, b) => a - b)).toEqual(guardedLines);
  });
});
