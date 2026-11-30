---
"@omnidotdev/synapse-api": patch
---

Deleting an Omni account now erases everything Synapse keeps for it: API keys are revoked immediately and then removed along with provider keys, usage history, and preferences. Deleting a workspace now also removes its API keys and their usage history instead of only revoking them.
