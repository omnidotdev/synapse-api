---
"@omnidotdev/synapse-api": patch
---

Synapse now periodically checks its accounts against the identity provider and erases the data of any account that was deleted there but whose deletion notice never arrived, and finishes any deletion that left data behind. Operators enable it with the optional `USER_LOOKUP_SERVICE_KEY`.
