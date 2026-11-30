---
"@omnidotdev/synapse-api": patch
---

API keys now always get the limits of the plan they are billed to. A plan saved only in Synapse, with no matching active plan on the account, is no longer honored: such keys get Free limits. If the current plan briefly cannot be confirmed, a key keeps the plan last confirmed within the past hour, then gets Free limits. Keys that belong to a workspace or another product no longer pick up their creator's personal plan, and plan changes reach API keys within a minute
