---
"@omnidotdev/synapse-api": minor
---

Synapse now contributes to Omni's "Download your data" archive. `GET /account-export/:userId?personalWorkspaceId=<organizationId>`, callable only with the `ACCOUNT_EXPORT_SERVICE_KEY` bearer key (never a user's token or an API key; unset, it answers 503), returns a person's Synapse data as JSON: their account, preferences, which providers they brought their own key for, and their API keys (name, last four characters and dates only) with usage history, plus their personal workspace's projects, API keys and usage. Key values, key hashes and provider keys are never included, and the response lists what it leaves out and how to get it. Large usage histories are streamed a page at a time.
