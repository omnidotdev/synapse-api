import { Elysia } from "elysia";

import { accountExportServiceKey } from "lib/config/env.config";
import { dbPool } from "lib/db";
import { checkExportAuth, isUuid } from "./auth";
import { exportDocument, readAccount } from "./document";
import { jsonStream } from "./jsonStream";

import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type * as schema from "lib/db/schema";

type ExportDb = PgDatabase<NodePgQueryResultHKT, typeof schema>;

/**
 * GET /account-export/:userId?personalWorkspaceId=<organizationId>: Synapse's
 * part of a person's "Download your data" archive (see document.ts).
 *
 * Called only by Gatekeeper, which builds the archive in the background and
 * has already authenticated the person, with
 * `Authorization: Bearer <ACCOUNT_EXPORT_SERVICE_KEY>`. No user token or
 * Synapse API key is accepted, and with the key unset every call is refused (503).
 * The JSON is streamed as it is read, a page of rows at a time, so the
 * response has no Content-Length; a failure once it has started cuts the
 * response off rather than ending it as valid but incomplete JSON
 */

/**
 * A log line for a failure without the failed query: Drizzle's own message
 * echoes the query and its parameters (user and key ids)
 */
const errorSummary = (err: unknown): string => {
  if (!(err instanceof Error)) return "unknown error";
  if (err.cause instanceof Error) return `${err.name}: ${err.cause.message}`;
  if (err.message.startsWith("Failed query")) return err.name;
  return `${err.name}: ${err.message}`;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Answer an export request.
 * @param request - The request.
 * @param deps - Database, the configured key (read per request), and the clock.
 */
const handleAccountExport = async (
  request: Request,
  {
    userId,
    db,
    serviceKey,
    now = new Date(),
  }: {
    userId: string;
    db: ExportDb;
    serviceKey: string | undefined;
    now?: Date;
  },
): Promise<Response> => {
  const auth = checkExportAuth(
    request.headers.get("authorization"),
    serviceKey,
  );

  if (auth === "unconfigured") {
    console.error(
      "[AccountExport] refused: ACCOUNT_EXPORT_SERVICE_KEY is not set",
    );
    return json(503, { error: "Account export is unavailable" });
  }

  if (auth !== "ok") return json(401, { error: "Unauthorized" });

  // read from the URL itself, so a repeated parameter is refused rather than
  // one of its values picked: undefined when not given, null when invalid
  const given = new URL(request.url).searchParams.getAll("personalWorkspaceId");
  const workspaceId =
    given.length === 0
      ? undefined
      : given.length === 1 && given[0] && isUuid(given[0])
        ? given[0]
        : null;

  if (!isUuid(userId) || workspaceId === null)
    return json(400, { error: "Invalid user or workspace id" });

  try {
    const account = await readAccount(db, userId);

    const body = jsonStream(
      exportDocument(db, {
        userId,
        personalWorkspaceId: workspaceId,
        account,
        now,
      }),
      (err) =>
        console.error(`[AccountExport] stream failed: ${errorSummary(err)}`),
    );

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error(`[AccountExport] failed: ${errorSummary(err)}`);
    return json(500, { error: "Account export failed, try again later" });
  }
};

/**
 * The export route.
 * @param db - Database (the pool unless a test passes its own).
 * @param serviceKey - Reads the configured key at request time.
 */
export const createAccountExportRoutes = ({
  db = dbPool,
  serviceKey = accountExportServiceKey,
}: {
  db?: ExportDb;
  serviceKey?: () => string | undefined;
} = {}) =>
  new Elysia({ prefix: "/account-export" }).get(
    "/:userId",
    ({ request, params }) =>
      handleAccountExport(request, {
        userId: params.userId,
        db,
        serviceKey: serviceKey(),
      }),
  );

export default createAccountExportRoutes();
