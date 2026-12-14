---
"@omnidotdev/synapse-api": patch
---

Server logs and traces no longer record an API key's hash, an encrypted provider key, or a user's email and name when a database query fails. Failures are recorded by the database's own error, without the query's parameters.
