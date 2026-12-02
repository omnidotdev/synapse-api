// Runs as its own preload, ahead of preload.ts, whose imports load
// env.config (which reads env once at import)

// Give tests a fixed cost limit, independent of the deployment's, so the armor
// cost limit can be exercised
process.env.GRAPHQL_MAX_COMPLEXITY_COST = "1000";
