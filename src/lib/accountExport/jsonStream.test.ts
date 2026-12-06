import { describe, expect, mock, test } from "bun:test";

import {
  isoTimestamp,
  jsonStream,
  lazy,
  pagedRows,
  streamedList,
  streamedObject,
} from "./jsonStream";

const readAll = async (stream: ReadableStream<Uint8Array>) =>
  new Response(stream).text();

describe("jsonStream", () => {
  test("writes plain, streamed, nested and lazy values as valid JSON", async () => {
    const doc = {
      a: 1,
      b: 'two "quoted"\n',
      c: null,
      skipped: undefined,
      list: streamedList(async function* () {
        yield { x: 1 };
        yield [1, 2];
        yield "three";
      }),
      empty: streamedList(async function* () {}),
      nested: streamedObject({
        deep: lazy(async () => ({
          y: streamedList(async function* () {
            yield true;
          }),
        })),
      }),
      arr: [lazy(async () => 5), { z: Number.NaN }],
    };

    expect(JSON.parse(await readAll(jsonStream(doc, () => {})))).toEqual({
      a: 1,
      b: 'two "quoted"\n',
      c: null,
      list: [{ x: 1 }, [1, 2], "three"],
      empty: [],
      nested: { deep: { y: [true] } },
      arr: [5, { z: null }],
    });
  });

  test("loads lazy values only when the writer reaches them", async () => {
    const order: string[] = [];
    const doc = {
      first: lazy(async () => {
        order.push("first");
        return 1;
      }),
      second: lazy(async () => {
        order.push("second");
        return 2;
      }),
    };

    const stream = jsonStream(doc, () => {});
    expect(order).toEqual([]);
    await readAll(stream);
    expect(order).toEqual(["first", "second"]);
  });

  test("errors the stream and reports a failure mid-document", async () => {
    const onError = mock();
    const doc = {
      rows: streamedList(async function* () {
        yield 1;
        throw new Error("database went away");
      }),
    };

    expect(readAll(jsonStream(doc, onError))).rejects.toThrow(
      "database went away",
    );
    await Bun.sleep(0);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("splits a large document into several chunks", async () => {
    const doc = streamedList(async function* () {
      for (let index = 0; index < 5000; index++)
        yield { index, filler: "x".repeat(40) };
    });

    const reader = jsonStream(doc, () => {}).getReader();
    let chunks = 0;
    let text = "";
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks++;
      text += decoder.decode(value, { stream: true });
    }

    expect(chunks).toBeGreaterThan(1);
    expect(JSON.parse(text)).toHaveLength(5000);
  });
});

describe("pagedRows", () => {
  test("reads page after page until a short page", async () => {
    const data = Array.from({ length: 7 }, (_, index) => index);
    const calls: (number | undefined)[] = [];

    const rows: number[] = [];
    for await (const row of pagedRows<number>(async (last, limit) => {
      calls.push(last);
      const from = last === undefined ? 0 : last + 1;
      return data.slice(from, from + limit);
    }, 3))
      rows.push(row);

    expect(rows).toEqual(data);
    expect(calls).toEqual([undefined, 2, 5]);
  });

  test("an exact multiple of the page size ends on an empty page", async () => {
    const data = [0, 1, 2, 3];
    const rows: number[] = [];
    for await (const row of pagedRows<number>(async (last, limit) => {
      const from = last === undefined ? 0 : last + 1;
      return data.slice(from, from + limit);
    }, 2))
      rows.push(row);

    expect(rows).toEqual(data);
  });
});

describe("isoTimestamp", () => {
  test("normalizes Postgres timestamp text to ISO 8601 UTC", () => {
    expect(isoTimestamp("2026-12-05 10:00:00.123456+00")).toBe(
      "2026-12-05T10:00:00.123Z",
    );
    expect(isoTimestamp("2026-12-05 10:00:00+02")).toBe(
      "2026-12-05T08:00:00.000Z",
    );
    expect(isoTimestamp("2026-12-05 10:00:00.5-05:30")).toBe(
      "2026-12-05T15:30:00.500Z",
    );
    expect(isoTimestamp("2026-12-05T10:00:00.000Z")).toBe(
      "2026-12-05T10:00:00.000Z",
    );
  });

  test("keeps null and accepts a Date", () => {
    expect(isoTimestamp(null)).toBeNull();
    expect(isoTimestamp(undefined)).toBeNull();
    expect(isoTimestamp(new Date(0))).toBe("1970-01-01T00:00:00.000Z");
  });
});
