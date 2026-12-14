import { DrizzleQueryError } from "drizzle-orm";

/**
 * What a failure may log: its name and message, except a failed query's,
 * whose message carries the query's parameters (an API key's hash, an
 * encrypted provider key, a user's email and name), so its underlying driver
 * error is named instead
 */
export const logSafeError = (error: unknown): string => {
  if (!(error instanceof Error)) return "unknown error";

  if (error instanceof DrizzleQueryError) {
    return error.cause instanceof Error
      ? `failed query: ${error.cause.message}`
      : "failed query";
  }

  return `${error.name}: ${error.message}`;
};
