---
"@omnidotdev/synapse-api": patch
---

Revoked API keys stop working right away. Revoking a key, removing a workspace resource, or deleting a workspace now evicts the key from the gateway's key cache, instead of leaving it usable for up to a minute. Operators set the optional `GATEWAY_URL` to enable this; without it the previous cache-expiry behavior applies.
