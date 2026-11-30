---
"@omnidotdev/synapse-api": patch
---

A deleted account is now marked deleted on Synapse's side, and any request carrying a token for it is refused with 401 instead of re-saving its name and email. Usage-page requests now validate tokens with the identity provider instead of only checking the signature offline, and cached sign-in checks are re-validated after 30 seconds instead of 2 minutes.
