# @omnidotdev/synapse-api

## 0.2.0

### Minor Changes

- [#135](https://github.com/omnidotdev/synapse-api/pull/135) [`650f01d`](https://github.com/omnidotdev/synapse-api/commit/650f01d71691d16328b6e83b8195405ca4c826ad) Thanks [@coopbri](https://github.com/coopbri)! - Workspace admins on Synapse Pro and Team can now create credit-billed API keys, which use Omni's provider accounts and draw from the workspace's prepaid credits. These keys count toward the plan's key limit, and they can't be created while billing is unavailable.

### Patch Changes

- [#122](https://github.com/omnidotdev/synapse-api/pull/122) [`da532dc`](https://github.com/omnidotdev/synapse-api/commit/da532dc9097b10b6c700b979a26925184db962e9) Thanks [@coopbri](https://github.com/coopbri)! - Security: dependency update. The GraphQL server now runs GraphQL Yoga 5, the version the API is built and tested against, instead of an older copy with an unpatched dependency advisory. Errors for malformed or invalid GraphQL requests now include an error code (`extensions.code`)

- [#133](https://github.com/omnidotdev/synapse-api/pull/133) [`c030f70`](https://github.com/omnidotdev/synapse-api/commit/c030f708d31bdc03897a27a1e5aadb354885c47c) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL requests that repeat the same fragments many times are now priced quickly, so they can no longer slow the API down.

- [#128](https://github.com/omnidotdev/synapse-api/pull/128) [`31214ca`](https://github.com/omnidotdev/synapse-api/commit/31214ca426df7710cb70426939f816546fe145ee) Thanks [@coopbri](https://github.com/coopbri)! - Synapse now accepts only EdDSA-signed sign-in tokens, matching Omni's identity service.

- [#130](https://github.com/omnidotdev/synapse-api/pull/130) [`51ecfdb`](https://github.com/omnidotdev/synapse-api/commit/51ecfdbb4ff946219318555da04804cc27802007) Thanks [@coopbri](https://github.com/coopbri)! - Rate limits now apply per client instead of being shared by everyone behind the proxy.

- [#124](https://github.com/omnidotdev/synapse-api/pull/124) [`781ed18`](https://github.com/omnidotdev/synapse-api/commit/781ed181eaa8f807670c5f7667b95f0b7055640b) Thanks [@coopbri](https://github.com/coopbri)! - Server logs and traces describe an error by its name and codes instead of its full message, which can repeat a request's data.

- [#127](https://github.com/omnidotdev/synapse-api/pull/127) [`b5ced58`](https://github.com/omnidotdev/synapse-api/commit/b5ced5877533d1c63734c0ddb95afae637c738fd) Thanks [@coopbri](https://github.com/coopbri)! - Synapse now records requests made with sign-in tokens issued for other apps. Nothing is refused yet.

- [#125](https://github.com/omnidotdev/synapse-api/pull/125) [`27b601e`](https://github.com/omnidotdev/synapse-api/commit/27b601edaa38879b3da36ea62108dc1b4440cd7f) Thanks [@coopbri](https://github.com/coopbri)! - A workspace API key now stops working when the person who created it leaves the workspace or is no longer one of its admins. Each key is checked against the creator's current role when the gateway resolves it, and a member removal or demotion from the identity provider revokes the keys they created there right away. Keys created after the change are left alone, so a late or repeated notice cannot revoke a newer key.

## 0.1.0

### Minor Changes

- [#118](https://github.com/omnidotdev/synapse-api/pull/118) [`e4d95c3`](https://github.com/omnidotdev/synapse-api/commit/e4d95c3319945e2f0bc96e6717daaee314b8d7aa) Thanks [@coopbri](https://github.com/coopbri)! - Synapse now contributes to Omni's "Download your data" archive. `GET /account-export/:userId?personalWorkspaceId=<organizationId>`, callable only with the `ACCOUNT_EXPORT_SERVICE_KEY` bearer key (never a user's token or an API key; unset, it answers 503), returns a person's Synapse data as JSON: their account, preferences, which providers they brought their own key for, and their API keys (name, last four characters and dates only) with usage history, plus their personal workspace's projects, API keys and usage. Key values, key hashes and provider keys are never included, and the response lists what it leaves out and how to get it. Large usage histories are streamed a page at a time.

- [#93](https://github.com/omnidotdev/synapse-api/pull/93) [`3e36023`](https://github.com/omnidotdev/synapse-api/commit/3e360234a29135299ca57458ace394e22164f3ea) Thanks [@coopbri](https://github.com/coopbri)! - Buying credits has moved to your Omni account, where you can pick a credit pack. The old fixed-amount credit checkout is removed.

- [#117](https://github.com/omnidotdev/synapse-api/pull/117) [`efd526a`](https://github.com/omnidotdev/synapse-api/commit/efd526a15960ad14552376a6308c2fb2a4ae8b18) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. The query cost limit now prices every list at the rows it reads, including a `first` passed as a variable, which it used to count as one row; the default limit moves from 400 to 10,000 to match.

- [`e94d386`](https://github.com/omnidotdev/synapse-api/commit/e94d386479d7a0bab27658b6ba2019a5bd8f34bd) Thanks [@coopbri](https://github.com/coopbri)! - Initial release of the Synapse API: manage provider keys, see usage and spend, and configure model routing.

- [#85](https://github.com/omnidotdev/synapse-api/pull/85) [`161a8d6`](https://github.com/omnidotdev/synapse-api/commit/161a8d6b335d9cecada8f7c5099b783cd54ac364) Thanks [@coopbri](https://github.com/coopbri)! - Daily usage per product is now recorded for accurate billing across Omni products.

- [#83](https://github.com/omnidotdev/synapse-api/pull/83) [`9d57953`](https://github.com/omnidotdev/synapse-api/commit/9d57953627366916c301b9ecf74bc80b993bb27d) Thanks [@coopbri](https://github.com/coopbri)! - If you belong to more than one workspace, each workspace now gets its own AI key, so using one never disrupts another. Replacing a key keeps the old one working for a few minutes to avoid interruptions, and new accounts get their free plan and credits set up automatically.

- [#82](https://github.com/omnidotdev/synapse-api/pull/82) [`119438f`](https://github.com/omnidotdev/synapse-api/commit/119438f7749bd78003dfd7732609ad8fce340c74) Thanks [@coopbri](https://github.com/coopbri)! - Other Omni products can now give you AI access billed to that product's plan, without affecting your own Synapse plan or monthly request allowance. Existing keys work exactly as before.

- [#87](https://github.com/omnidotdev/synapse-api/pull/87) [`86cd7c4`](https://github.com/omnidotdev/synapse-api/commit/86cd7c4a213e5c6909c7a96e2bdcd7008c177513) Thanks [@coopbri](https://github.com/coopbri)! - API keys now belong to a workspace and bill to it, so a paid workspace's keys get its plan and share its monthly request allowance. Workspace members can see the workspace's keys, admins can revoke any of them and set a spending limit ($10 minimum), and deleting a workspace revokes its keys. Existing keys move to their owner's personal workspace.

### Patch Changes

- [#101](https://github.com/omnidotdev/synapse-api/pull/101) [`185b104`](https://github.com/omnidotdev/synapse-api/commit/185b104eb817b150855a28ccbec59ac36ff47da7) Thanks [@coopbri](https://github.com/coopbri)! - The production build now runs in production mode, so API errors no longer include internal details and GraphQL runs without development overhead

- [#106](https://github.com/omnidotdev/synapse-api/pull/106) [`348330e`](https://github.com/omnidotdev/synapse-api/commit/348330e6198d75392fc01db0a943f75f177c61bf) Thanks [@coopbri](https://github.com/coopbri)! - Synapse now periodically checks its accounts against the identity provider and erases the data of any account that was deleted there but whose deletion notice never arrived, and finishes any deletion that left data behind. Operators enable it with the optional `USER_LOOKUP_SERVICE_KEY`.

- [#105](https://github.com/omnidotdev/synapse-api/pull/105) [`99adb11`](https://github.com/omnidotdev/synapse-api/commit/99adb11a5cc3579fccf8483a0c4a62f8fc7af298) Thanks [@coopbri](https://github.com/coopbri)! - A deleted account is now marked deleted on Synapse's side, and any request carrying a token for it is refused with 401 instead of re-saving its name and email. Usage-page requests now validate tokens with the identity provider instead of only checking the signature offline, and cached sign-in checks are re-validated after 30 seconds instead of 2 minutes.

- [#96](https://github.com/omnidotdev/synapse-api/pull/96) [`ec6ef32`](https://github.com/omnidotdev/synapse-api/commit/ec6ef32686bf1b8441f729a97b2ece238971fb9b) Thanks [@coopbri](https://github.com/coopbri)! - NVIDIA is no longer accepted as a default provider preference: the managed gateway no longer routes to the NVIDIA hosted API, whose terms allow trial use only

- [#114](https://github.com/omnidotdev/synapse-api/pull/114) [`06876c8`](https://github.com/omnidotdev/synapse-api/commit/06876c897aeecd37532ce7c49db50f37e00350ec) Thanks [@coopbri](https://github.com/coopbri)! - Plan changes keep reaching the right cached Synapse limits: a user's limits are always cached under their identity provider id and a workspace's under its organization id, with type checks and end to end tests that fail if any limit check keys on a local user id, a workspace slug, or a workspace row id instead.

- [#113](https://github.com/omnidotdev/synapse-api/pull/113) [`2244cbb`](https://github.com/omnidotdev/synapse-api/commit/2244cbb20320bb106a119bc39285563d9b799584) Thanks [@coopbri](https://github.com/coopbri)! - Plan changes keep clearing a workspace's and a user's cached Synapse limits: every limit check (key resolution, API key, workspace and provider key creation, usage history, audit logging) and the plan change handler now derive the cached entry from one shared key, with tests that fail if any of them builds it on its own.

- [#95](https://github.com/omnidotdev/synapse-api/pull/95) [`38d855a`](https://github.com/omnidotdev/synapse-api/commit/38d855a1a37ddfecb02a77977a49c2098eccca2c) Thanks [@coopbri](https://github.com/coopbri)! - Security: the GraphQL API no longer exposes raw table reads. Accounts, usage, preferences and API key details are available only through the fields that check you own them, and stored provider credentials are no longer part of the GraphQL schema.

- [#116](https://github.com/omnidotdev/synapse-api/pull/116) [`2e5156f`](https://github.com/omnidotdev/synapse-api/commit/2e5156f1d6978ff6d7ac2918c41fcd5c0c7a6160) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL queries are no longer rejected as too expensive or too deep just for being written with fragments: a fragment now counts the same as the fields it selects

- [#104](https://github.com/omnidotdev/synapse-api/pull/104) [`2c344ad`](https://github.com/omnidotdev/synapse-api/commit/2c344ad8ec60ded2a2d5dfae42fae3f352d21c1d) Thanks [@coopbri](https://github.com/coopbri)! - Deleting an Omni account now erases what Synapse keeps for it: API keys are revoked immediately, provider keys and preferences are removed, and personally billed keys are removed with their usage history. Keys billed to a workspace stay revoked with their usage so the workspace's allowance and billing stay correct, and the account's name, email, and avatar are cleared. Deleting a workspace now also revokes the product keys billed to it and removes the workspace's keys and their usage history.

- [#103](https://github.com/omnidotdev/synapse-api/pull/103) [`fda4edf`](https://github.com/omnidotdev/synapse-api/commit/fda4edf5e93199c928d785f30de5fcd627374d50) Thanks [@coopbri](https://github.com/coopbri)! - Revoked API keys stop working right away. Revoking a key, removing a workspace resource, or deleting a workspace now evicts the key from the gateway's key cache, instead of leaving it usable for up to a minute. Operators set the optional `GATEWAY_URL` to enable this; without it the previous cache-expiry behavior applies.

- [#107](https://github.com/omnidotdev/synapse-api/pull/107) [`ed3761e`](https://github.com/omnidotdev/synapse-api/commit/ed3761eef2928b8e533cf287fac421f606046867) Thanks [@coopbri](https://github.com/coopbri)! - API keys now always get the limits of the plan they are billed to. A plan saved only in Synapse, with no matching active plan on the account, is no longer honored: such keys get Free limits. If the current plan briefly cannot be confirmed, a key keeps the plan last confirmed within the past hour, then gets Free limits. Keys that belong to a workspace or another product no longer pick up their creator's personal plan, and plan changes reach API keys within a minute

- [#112](https://github.com/omnidotdev/synapse-api/pull/112) [`e869859`](https://github.com/omnidotdev/synapse-api/commit/e8698598a23fff577c9c9c1ddbccf8124d844f39) Thanks [@coopbri](https://github.com/coopbri)! - A plan change now applies to a workspace's or user's Synapse limits as soon as the billing service reports it, instead of after up to a minute, and a user's new tier shows on their account right away. Other workspaces keep their cached limits, and another product's plan change no longer touches Synapse.

- [#84](https://github.com/omnidotdev/synapse-api/pull/84) [`64b2d68`](https://github.com/omnidotdev/synapse-api/commit/64b2d68a182130bbaf3e2e685b0eca358cd1cd98) Thanks [@coopbri](https://github.com/coopbri)! - Fixed plan and workspace checks that could fail, so quotas and workspace pages reflect your current plan.

- [#110](https://github.com/omnidotdev/synapse-api/pull/110) [`1e58d7b`](https://github.com/omnidotdev/synapse-api/commit/1e58d7b7b7186fc4dfd478db64feaac5aacab638) Thanks [@coopbri](https://github.com/coopbri)! - Internal: auth helpers are imported from the providers auth entry again now that it no longer needs better-auth.

- [#108](https://github.com/omnidotdev/synapse-api/pull/108) [`87b6682`](https://github.com/omnidotdev/synapse-api/commit/87b6682d314f9dbca3a081c29d65f1ea0703a88e) Thanks [@coopbri](https://github.com/coopbri)! - Plan features (bring your own key, managed keys, audit logs) and request overage rates are read correctly whatever form the billing service sends them in.

- [#109](https://github.com/omnidotdev/synapse-api/pull/109) [`866e2c0`](https://github.com/omnidotdev/synapse-api/commit/866e2c00456589d071fa0bce3d2476a2411f7911) Thanks [@coopbri](https://github.com/coopbri)! - A plan limit the billing service sends in a form that is not a limit no longer counts as unlimited; the plan default applies instead.

- [#97](https://github.com/omnidotdev/synapse-api/pull/97) [`74a8723`](https://github.com/omnidotdev/synapse-api/commit/74a87234aa3817ffa0769c29c2cff619f09839a9) Thanks [@coopbri](https://github.com/coopbri)! - Move to the `@omnidotdev/providers` v0.2.0 release.

- [#119](https://github.com/omnidotdev/synapse-api/pull/119) [`30a571b`](https://github.com/omnidotdev/synapse-api/commit/30a571ba1bf3fe4956a8af3a7a62dbafb9bc4e95) Thanks [@coopbri](https://github.com/coopbri)! - Stop recording GraphQL inputs and results in traces and logs, so secrets such as a new API key never reach them

- [#86](https://github.com/omnidotdev/synapse-api/pull/86) [`9b3aaaf`](https://github.com/omnidotdev/synapse-api/commit/9b3aaaf967576155ddfea345d695adc7c2fee59a) Thanks [@coopbri](https://github.com/coopbri)! - Request overage now follows your plan's published rate, and the free plan stops at its monthly allowance.

- [#119](https://github.com/omnidotdev/synapse-api/pull/119) [`30a571b`](https://github.com/omnidotdev/synapse-api/commit/30a571ba1bf3fe4956a8af3a7a62dbafb9bc4e95) Thanks [@coopbri](https://github.com/coopbri)! - Route usage and threshold events to the organization a key belongs to, instead of its Synapse workspace id

- [#90](https://github.com/omnidotdev/synapse-api/pull/90) [`abbade7`](https://github.com/omnidotdev/synapse-api/commit/abbade7ace2087833e871b167aec534ce9ed2423) Thanks [@coopbri](https://github.com/coopbri)! - Fixed usage not being recorded for some requests. Usage and spend are now tracked for every request at sub-cent precision, across chat, embeddings, transcription, speech, and images.

- [#115](https://github.com/omnidotdev/synapse-api/pull/115) [`bae2e5d`](https://github.com/omnidotdev/synapse-api/commit/bae2e5d3456cdfe008ab76e57c8181a184a28c72) Thanks [@coopbri](https://github.com/coopbri)! - A sign-in verified in the last 5 minutes keeps working while Omni sign-in is briefly unavailable, instead of every request being refused until it recovers
