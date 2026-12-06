# Listing Partner tag

Blockchain IQ Listing Partners identify their calls with the `x-biq-partner` request header. Source: https://www.blockchainiq.co/x402/marketplace/providers - "Partners identify their calls to our API with the x-biq-partner header." The API also lists `X-BIQ-Partner` in its `Access-Control-Allow-Headers`. The header is attribution only and does not change the price.

This plugin sends `x-biq-partner: <tag>` on every paid request (both the first, unpaid request that returns the 402 and the paid retry). Free catalogue and key lookups do not carry it. Redirects are never followed, so the header is only ever sent to the configured API origin.

- Default tag: `gbmrafli`.
- Change it with the `BIQ_PARTNER_TAG` setting; `off` removes the header.
- Allowed characters: letters, digits, `.`, `_`, `-` (max 64).

Becoming a Listing Partner is arranged with Blockchain IQ (partnerships@blockchainiq.co); the tag is only recognised once they have activated it.
