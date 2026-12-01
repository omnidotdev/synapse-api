---
"@omnidotdev/synapse-api": patch
---

Plan changes keep clearing a workspace's cached Synapse limits: key resolution and the plan change handler now derive the cached entry from one shared key, with a test that fails if either side changes it alone.
