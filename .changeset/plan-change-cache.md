---
"@omnidotdev/synapse-api": patch
---

A plan change now applies to a workspace's or user's Synapse limits as soon as the billing service reports it, instead of after up to a minute, and a user's new tier shows on their account right away. Other workspaces keep their cached limits, and another product's plan change no longer touches Synapse.
