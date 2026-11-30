---
"@omnidotdev/synapse-api": patch
---

Deleting an Omni account now erases what Synapse keeps for it: API keys are revoked immediately, provider keys and preferences are removed, and personally billed keys are removed with their usage history. Keys billed to a workspace stay revoked with their usage so the workspace's allowance and billing stay correct, and the account's name, email, and avatar are cleared. Deleting a workspace now also revokes the product keys billed to it and removes the workspace's keys and their usage history.
