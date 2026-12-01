import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Every entitlement read and cache clear must take its billing entity from
 * `entitlementCacheTarget` or `userEntitlementCacheTarget`
 * (lib/billing/billingAccounts), so the key a read caches under and the key an
 * entitlement event clears cannot drift apart. The end to end guard
 * (src/__tests__/integration/entitlementCacheInvalidation.test.ts) proves the
 * helper keys match for the resolve route; this scan fails any other call site,
 * the generated GraphQL schema included, that builds an entity inline.
 *
 * The right entity type with the wrong id is a type error: the helpers take
 * branded ids minted only by `identityProviderUserIdOf` and `organizationIdOf`
 * (see entitlementCacheIds.test.ts). This scan closes what types cannot: a
 * brand forged with a cast, or a constructor handed a row id or slug under the
 * right field name. src/__tests__/integration/entitlementCacheIds.test.ts
 * proves every read path, the untyped generated schema included, keys on the
 * ids an entitlement event clears.
 */

const SRC = join(import.meta.dir, "../..");

/** The only module allowed to spell a billing entity out */
const HELPER_FILE = "lib/billing/billingAccounts.ts";

/**
 * Not billing provider keys: the app's own cache namespace (`org:`, `user:`
 * session and preference keys)
 */
const UNRELATED_KEY_FILES = new Set(["lib/cache/keys.ts"]);

/**
 * Calls that read or clear the billing provider's entitlement cache, with the
 * index of the argument naming the entity type
 */
const ENTITY_CALLS = [
  { pattern: /\.getEntitlements\s*\(/g, entityArg: 0 },
  { pattern: /\.getEntitlementsResult\s*\(/g, entityArg: 0 },
  { pattern: /\.invalidateCache\??\.?\s*\(/g, entityArg: 0 },
  { pattern: /\bresolveEntitlements\s*\(/g, entityArg: 1 },
];

/** An entity object spelled out inline instead of built by a helper */
const INLINE_ENTITY =
  /entityType\s*:\s*["'`](organization|user)["'`]\s*[,}\n]/g;

/** A provider cache key (`<entityType>:<entityId>:...`) built by hand */
const INLINE_KEY = /`(organization|user):\$\{/g;

/** A branded billing id forged with a cast instead of minted by its constructor */
const BRAND_CAST = /\bas\s+(IdentityProviderUserId|OrganizationId)\b/g;

/**
 * A billing id constructor handed a row id or slug under the right field name
 * (`organizationIdOf({ organizationId: workspace.slug })`)
 */
const MISLABELED_ID =
  /\b(identityProviderUserIdOf|organizationIdOf)\s*\(\s*\{\s*(identityProviderId|organizationId)\s*:\s*[\w.?!]*\b(id|slug)\s*,?\s*\}/g;

/** Every TypeScript source file that ships, generated output included */
const sourceFiles = (): string[] =>
  readdirSync(SRC, { recursive: true })
    .filter((file): file is string => typeof file === "string")
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        !file.endsWith(".test.ts") &&
        !file.startsWith("__tests__/") &&
        !file.startsWith("test/"),
    )
    .map((file) => join(SRC, file));

/**
 * Split the arguments of the call whose opening parenthesis ends at `open`,
 * honoring nesting and string literals
 */
const callArguments = (source: string, open: number): string[] => {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";

  for (let i = open; i < source.length; i++) {
    const char = source[i] as string;

    if (quote) {
      current += char;
      if (char === "\\") {
        current += source[i + 1] ?? "";
        i++;
      } else if (char === quote) quote = null;
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      current += char;
    } else if ("([{".includes(char)) {
      depth++;
      current += char;
    } else if (")]}".includes(char)) {
      if (depth === 0) {
        args.push(current.trim());
        return args;
      }
      depth--;
      current += char;
    } else if (char === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else current += char;
  }

  return args;
};

interface Violation {
  file: string;
  line: number;
  code: string;
}

/**
 * Find inline billing entities in one source text
 * @returns The violations, and how many entitlement calls were checked
 */
const scanSource = (
  file: string,
  source: string,
): { violations: Violation[]; checkedCalls: number } => {
  const violations: Violation[] = [];
  let checkedCalls = 0;

  const lineOf = (index: number) => source.slice(0, index).split("\n").length;
  const flag = (index: number, code: string) =>
    violations.push({ file, line: lineOf(index), code: code.trim() });

  for (const { pattern, entityArg } of ENTITY_CALLS) {
    for (const match of source.matchAll(pattern)) {
      const open = match.index + match[0].length;
      const entityType = callArguments(source, open)[entityArg];

      // A forwarded parameter or a signature, not a call naming an entity
      if (entityType === undefined) continue;

      checkedCalls++;

      // A literal (or a ternary of literals) names the entity by hand
      if (/["'`]/.test(entityType))
        flag(match.index, `${match[0]}${entityType}`);
    }
  }

  if (file !== HELPER_FILE) {
    for (const match of source.matchAll(INLINE_ENTITY))
      flag(match.index, match[0]);

    if (!UNRELATED_KEY_FILES.has(file))
      for (const match of source.matchAll(INLINE_KEY))
        flag(match.index, match[0]);

    for (const match of source.matchAll(BRAND_CAST))
      flag(match.index, match[0]);
  }

  for (const match of source.matchAll(MISLABELED_ID))
    flag(match.index, match[0]);

  return { violations, checkedCalls };
};

describe("entitlement cache keys come only from the shared helpers", () => {
  const scanned = sourceFiles().map((path) => {
    const file = relative(SRC, path);
    return { file, ...scanSource(file, readFileSync(path, "utf-8")) };
  });

  test("no read or clear builds a billing entity inline", () => {
    expect(scanned.flatMap(({ violations }) => violations)).toEqual([]);
  });

  test.each([
    "generated/graphql/schema.executable.ts",
    "lib/graphql/plugins/apiKeys.plugin.ts",
    "lib/graphql/plugins/providerKeys.plugin.ts",
    "lib/graphql/plugins/usageAggregation.plugin.ts",
    "lib/graphql/plugins/workspaces.plugin.ts",
    "lib/logging/logAuditEvent.ts",
    "lib/providers/billing/webhooks.ts",
    "lib/routes/resolveKey.ts",
    "lib/routes/resolveProviderKeys.ts",
  ])("checks the entitlement calls in %s", (file) => {
    // Guards against the scan going blind (a moved file or a renamed call)
    expect(
      scanned.find((scan) => scan.file === file)?.checkedCalls,
    ).toBeGreaterThan(0);
  });

  test.each([
    [
      "a literal entity type",
      'billing.getEntitlements("organization", organizationId, "synapse")',
    ],
    [
      "a ternary of literals",
      'billing.getEntitlements(id ? "organization" : "user", id, "synapse")',
    ],
    [
      "a literal entity type on a multi-line call",
      'provider\n  .getEntitlementsResult(\n    "user",\n    userId,\n    APP_ID,\n  )',
    ],
    ["a literal clear", 'billing.invalidateCache?.("organization", orgId)'],
    [
      "a literal forwarded through the outage fallback",
      'resolveEntitlements(provider, "user", userId, "synapse")',
    ],
    [
      "an inline entity object",
      'const entity = { entityType: "organization", entityId: orgId };',
    ],
    [
      "a hand-built cache key",
      // Split so the sample stays a plain string, not a template placeholder
      "const key = `organization:$" + "{orgId}:synapse`;",
    ],
    ["a forged user id brand", "const id = user.id as IdentityProviderUserId;"],
    [
      "a forged organization id brand",
      "entitlementCacheTarget(workspace.slug as OrganizationId)",
    ],
    [
      "a local user id under the identity provider field",
      "identityProviderUserIdOf({ identityProviderId: observer.id })",
    ],
    [
      "a workspace slug under the organization field",
      "organizationIdOf({ organizationId: workspace.slug })",
    ],
    [
      "a workspace row id under the organization field",
      "organizationIdOf({\n  organizationId: deleted.id,\n})",
    ],
  ])("flags %s", (_label, code) => {
    expect(scanSource("lib/example.ts", code).violations).toHaveLength(1);
  });

  test("accepts entities built by the helpers", () => {
    const code = `
      const target = entitlementCacheTarget(organizationId);
      await billing.getEntitlements(target.entityType, target.entityId, "synapse");
      billing.invalidateCache?.(entity.entityType, entity.entityId);
      await resolveEntitlements(provider, billed.entityType, billed.entityId, "synapse");
      userEntitlementCacheTarget(identityProviderUserIdOf(observer));
      entitlementCacheTarget(organizationIdOf(args.input));
      organizationIdOf({ organizationId: key.organizationId });
      identityProviderUserIdOf({ identityProviderId: entityId });
    `;

    expect(scanSource("lib/example.ts", code)).toEqual({
      violations: [],
      checkedCalls: 3,
    });
  });
});
