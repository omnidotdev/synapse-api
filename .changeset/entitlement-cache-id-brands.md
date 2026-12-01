---
"@omnidotdev/synapse-api": patch
---

Plan changes keep reaching the right cached Synapse limits: a user's limits are always cached under their identity provider id and a workspace's under its organization id, with type checks and end to end tests that fail if any limit check keys on a local user id, a workspace slug, or a workspace row id instead.
