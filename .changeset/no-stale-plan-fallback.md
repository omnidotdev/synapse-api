---
"@omnidotdev/synapse-api": patch
---

API keys now always get the limits of the plan they are billed to. When the current plan cannot be confirmed, a key gets Free limits instead of a plan saved earlier, and keys that belong to a workspace or another product no longer pick up their creator's personal plan. Plan changes also reach API keys within a minute
