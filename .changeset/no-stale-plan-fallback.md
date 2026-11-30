---
"@omnidotdev/synapse-api": patch
---

API keys now always get the limits of the plan they are billed to. If the current plan briefly cannot be confirmed, a key keeps the plan last confirmed within the past hour, then gets Free limits, instead of relying on a plan saved long ago. Keys that belong to a workspace or another product no longer pick up their creator's personal plan, and plan changes reach API keys within a minute
