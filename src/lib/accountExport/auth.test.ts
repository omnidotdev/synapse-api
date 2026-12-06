import { describe, expect, test } from "bun:test";

import { checkExportAuth, isUuid } from "./auth";

describe("checkExportAuth", () => {
  test("is unconfigured without a key", () => {
    expect(checkExportAuth("Bearer anything", undefined)).toBe("unconfigured");
    expect(checkExportAuth("Bearer anything", null)).toBe("unconfigured");
    expect(checkExportAuth("Bearer anything", "  ")).toBe("unconfigured");
  });

  test("accepts only the configured key as a bearer token", () => {
    expect(checkExportAuth("Bearer s3cret", "s3cret")).toBe("ok");
    expect(checkExportAuth("Bearer s3cret", " s3cret ")).toBe("ok");
    expect(checkExportAuth("Bearer s3cre", "s3cret")).toBe("unauthorized");
    expect(checkExportAuth("Bearer s3cretx", "s3cret")).toBe("unauthorized");
    expect(checkExportAuth("bearer s3cret", "s3cret")).toBe("unauthorized");
    expect(checkExportAuth("s3cret", "s3cret")).toBe("unauthorized");
    expect(checkExportAuth("Bearer ", "s3cret")).toBe("unauthorized");
    expect(checkExportAuth(null, "s3cret")).toBe("unauthorized");
    expect(checkExportAuth(undefined, "s3cret")).toBe("unauthorized");
  });
});

describe("isUuid", () => {
  test("accepts UUIDs only", () => {
    expect(isUuid("e5d5d4ce-1ee4-42c0-b223-7ad2173a4616")).toBe(true);
    expect(isUuid("E5D5D4CE-1EE4-42C0-B223-7AD2173A4616")).toBe(true);
    expect(isUuid("e5d5d4ce1ee442c0b2237ad2173a4616")).toBe(false);
    expect(isUuid("")).toBe(false);
    expect(isUuid("../etc/passwd")).toBe(false);
  });
});
