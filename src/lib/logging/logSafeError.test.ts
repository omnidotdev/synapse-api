import { describe, expect, test } from "bun:test";

import { DrizzleQueryError } from "drizzle-orm";

import { logSafeError } from "./logSafeError";

describe("logSafeError", () => {
  test("never logs a failed query's parameters", () => {
    const error = new DrizzleQueryError(
      'insert into "api_key" ("key_hash") values ($1)',
      ["secret-key-hash"],
      new Error("deadlock detected"),
    );

    const logged = logSafeError(error);

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain("secret-key-hash");
  });

  test("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});
