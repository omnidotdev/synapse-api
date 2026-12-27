---
"@omnidotdev/synapse-api": patch
---

A workspace API key now stops working when the person who created it leaves the workspace or is no longer one of its admins. Each key is checked against the creator's current role when the gateway resolves it, and a member removal or demotion from the identity provider revokes the keys they created there right away. Keys created after the change are left alone, so a late or repeated notice cannot revoke a newer key.
