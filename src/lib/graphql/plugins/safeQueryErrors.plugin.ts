import { DrizzleQueryError } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { handleStreamOrSingleExecutionResult } from "graphql-yoga";

import { logSafeError } from "lib/logging/logSafeError";

import type { Plugin } from "graphql-yoga";

/** A GraphQL error restated by its failed query's driver error, if it has one */
const toSafeError = (error: GraphQLError): GraphQLError =>
  error.originalError instanceof DrizzleQueryError
    ? new GraphQLError(logSafeError(error.originalError), {
        nodes: error.nodes,
        source: error.source,
        positions: error.positions,
        path: error.path,
        originalError: error.originalError,
        extensions: error.extensions,
      })
    : error;

/**
 * Restate a failed query's GraphQL error by its driver error, since the query
 * error's message carries the query's parameters. `useOpenTelemetry` records
 * errors into the trace, and Yoga logs the errors it masks, both before
 * masking, so register this ahead of `useOpenTelemetry`. Clients still get the
 * masked error
 */
const useSafeQueryErrors = (): Plugin => ({
  onExecute: () => ({
    onExecuteDone: (payload) =>
      handleStreamOrSingleExecutionResult(payload, ({ result, setResult }) => {
        if (
          !result.errors?.some(
            (error) => error.originalError instanceof DrizzleQueryError,
          )
        )
          return;

        setResult({ ...result, errors: result.errors.map(toSafeError) });
      }),
  }),
});

export default useSafeQueryErrors;
