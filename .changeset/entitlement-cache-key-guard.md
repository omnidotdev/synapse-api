---
"@omnidotdev/synapse-api": patch
---

Plan changes keep clearing a workspace's and a user's cached Synapse limits: every limit check (key resolution, API key, workspace and provider key creation, usage history, audit logging) and the plan change handler now derive the cached entry from one shared key, with tests that fail if any of them builds it on its own.
