import { describe, expect, test } from "bun:test";

import {
  readEntitlementFlag,
  readEntitlementNumber,
} from "lib/billing/entitlementValue";

describe("readEntitlementNumber", () => {
  test("reads JSON numbers, including an explicit 0 and -1", () => {
    expect(readEntitlementNumber(250)).toBe(250);
    expect(readEntitlementNumber(0)).toBe(0);
    expect(readEntitlementNumber(-1)).toBe(-1);
  });

  test("parses numeric strings", () => {
    expect(readEntitlementNumber("250")).toBe(250);
    expect(readEntitlementNumber("0")).toBe(0);
  });

  test("is undefined for absent, blank, boolean and unparseable values", () => {
    expect(readEntitlementNumber(undefined)).toBeUndefined();
    expect(readEntitlementNumber(null)).toBeUndefined();
    expect(readEntitlementNumber("")).toBeUndefined();
    expect(readEntitlementNumber("unlimited")).toBeUndefined();
    expect(readEntitlementNumber(true)).toBeUndefined();
    expect(readEntitlementNumber(Number.NaN)).toBeUndefined();
  });
});

describe("readEntitlementFlag", () => {
  test("is on for 1, true and their string forms", () => {
    expect(readEntitlementFlag(1)).toBe(true);
    expect(readEntitlementFlag(true)).toBe(true);
    expect(readEntitlementFlag("1")).toBe(true);
    expect(readEntitlementFlag("true")).toBe(true);
  });

  test("is off for 0, false and any other present value", () => {
    expect(readEntitlementFlag(0)).toBe(false);
    expect(readEntitlementFlag(false)).toBe(false);
    expect(readEntitlementFlag("0")).toBe(false);
    expect(readEntitlementFlag("false")).toBe(false);
    expect(readEntitlementFlag("garbage")).toBe(false);
  });

  test("is undefined when absent", () => {
    expect(readEntitlementFlag(undefined)).toBeUndefined();
    expect(readEntitlementFlag(null)).toBeUndefined();
  });
});
