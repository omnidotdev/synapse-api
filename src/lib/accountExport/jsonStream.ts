/**
 * Streamed JSON documents.
 *
 * An account export can hold more rows than fit comfortably in memory, so the
 * document is described lazily and written piece by piece: plain values are
 * serialized as they are, `streamedList` rows are pulled from an async
 * iterable (a pager over the database) one at a time, and `lazy` values are
 * loaded only when the writer reaches them. Output is buffered into chunks of
 * about 64 KB, so a small row is not a network write of its own
 */

/** A plain JSON value */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

const STREAMED = Symbol("streamed");

interface StreamedList {
  [STREAMED]: "list";
  rows: () => AsyncIterable<JsonValue>;
}

interface StreamedObject {
  [STREAMED]: "object";
  fields: Record<string, Streamable | undefined>;
}

interface LazyValue {
  [STREAMED]: "lazy";
  load: () => Promise<Streamable>;
}

/** A value the writer can serialize, parts of it loaded as it goes */
export type Streamable =
  | JsonValue
  | StreamedList
  | StreamedObject
  | LazyValue
  | Streamable[]
  | { [key: string]: Streamable | undefined };

/** An array whose items are read from `rows` only as the writer reaches it */
export const streamedList = (
  rows: () => AsyncIterable<JsonValue>,
): StreamedList => ({ [STREAMED]: "list", rows });

/** An object whose field values may themselves be streamed */
export const streamedObject = (
  fields: Record<string, Streamable | undefined>,
): StreamedObject => ({ [STREAMED]: "object", fields });

/** A value loaded only when the writer reaches it */
export const lazy = (load: () => Promise<Streamable>): LazyValue => ({
  [STREAMED]: "lazy",
  load,
});

const isStreamed = (
  value: unknown,
): value is StreamedList | StreamedObject | LazyValue =>
  typeof value === "object" && value !== null && STREAMED in value;

/**
 * Serialize a value, yielding the JSON text in pieces.
 * @param value - The value to write.
 */
async function* writeValue(value: Streamable): AsyncGenerator<string> {
  if (isStreamed(value)) {
    if (value[STREAMED] === "lazy") {
      yield* writeValue(await (value as LazyValue).load());
      return;
    }

    if (value[STREAMED] === "list") {
      yield "[";
      let first = true;
      for await (const row of (value as StreamedList).rows()) {
        if (!first) yield ",";
        first = false;
        yield JSON.stringify(row);
      }
      yield "]";
      return;
    }

    yield* writeFields((value as StreamedObject).fields);
    return;
  }

  if (Array.isArray(value)) {
    yield "[";
    for (const [index, item] of value.entries()) {
      if (index > 0) yield ",";
      yield* writeValue(item);
    }
    yield "]";
    return;
  }

  if (typeof value === "object" && value !== null) {
    yield* writeFields(value);
    return;
  }

  // a non-finite number or undefined would not be JSON; write null instead
  yield JSON.stringify(value) ?? "null";
}

/** Serialize an object's fields, skipping undefined ones as JSON.stringify does */
async function* writeFields(
  fields: Record<string, Streamable | undefined>,
): AsyncGenerator<string> {
  yield "{";
  let first = true;
  for (const [key, field] of Object.entries(fields)) {
    if (field === undefined) continue;
    if (!first) yield ",";
    first = false;
    yield `${JSON.stringify(key)}:`;
    yield* writeValue(field);
  }
  yield "}";
}

/** Bytes buffered before a chunk is handed to the response */
const CHUNK_BYTES = 64 * 1024;

/**
 * A byte stream of a document's JSON text, produced as the reader pulls. A
 * failure while writing (a database read mid-stream) is passed to `onError`
 * and then errors the stream, so the response is cut off rather than ending
 * as valid but incomplete JSON
 * @param value - The document.
 * @param onError - Called once with the failure, for server-side logging.
 */
export const jsonStream = (
  value: Streamable,
  onError: (err: unknown) => void,
): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  const pieces = writeValue(value);

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        let buffered = "";
        while (buffered.length < CHUNK_BYTES) {
          const next = await pieces.next();
          if (next.done) {
            if (buffered) controller.enqueue(encoder.encode(buffered));
            controller.close();
            return;
          }
          buffered += next.value;
        }
        controller.enqueue(encoder.encode(buffered));
      } catch (err) {
        onError(err);
        controller.error(err);
      }
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
};

/** Rows read per page */
const EXPORT_PAGE_SIZE = 1000;

/**
 * Every row of a keyset-paged read, one page at a time.
 * @param readPage - Reads the page after `last` (the previous page's last row,
 * undefined for the first page), at most `limit` rows.
 * @param limit - Rows per page.
 */
export async function* pagedRows<Row>(
  readPage: (last: Row | undefined, limit: number) => Promise<Row[]>,
  limit = EXPORT_PAGE_SIZE,
): AsyncGenerator<Row> {
  let last: Row | undefined;
  while (true) {
    const page = await readPage(last, limit);
    yield* page;
    if (page.length < limit) return;
    last = page.at(-1);
  }
}

/**
 * A timestamp as ISO 8601 (UTC). Postgres hands timestamps back as text such
 * as `2026-12-05 10:00:00.123456+00`, which Date does not reliably parse, so
 * that form is normalized first. Null stays null
 * @param value - A timestamp string or Date.
 */
export const isoTimestamp = (
  value: string | Date | null | undefined,
): string | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();

  const match =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(
      value.trim(),
    );
  if (!match) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }

  const [, day, time, fraction = "0", zone = "Z"] = match;
  const millis = fraction.padEnd(3, "0").slice(0, 3);
  const offset =
    zone === "Z"
      ? "Z"
      : zone.length === 3
        ? `${zone}:00`
        : zone.includes(":")
          ? zone
          : `${zone.slice(0, 3)}:${zone.slice(3)}`;

  return new Date(`${day}T${time}.${millis}${offset}`).toISOString();
};
