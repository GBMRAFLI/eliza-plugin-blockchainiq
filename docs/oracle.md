# BIQ Signed Oracle

`BLOCKCHAINIQ_SIGNED_PRICE` buys one BIQ Price on Base (Blockchain IQ's own read of DEX pools, liquidity-weighted) as a report signed with EIP-712. Source: the `oracle-price` entry in the [live catalogue](https://www.blockchainiq.co/api/x402/v1).

| Catalogue id | Path | Cost |
|---|---|---|
| `oracle-price` | `GET /api/x402/v1/oracle/price/{symbol}` (`symbol`: token symbol on Base, e.g. `cbBTC`, `WETH`) | read from the catalogue at call time |
| `oracle-keys` | `GET /api/x402/v1/oracle/keys` | free |
| `oracle-log` | `GET /api/x402/v1/oracle/log/{day}` | free (every report signed that UTC day; not used by this plugin) |

A value that fails Blockchain IQ's pre-signing checks (stale, unpriced, thin support) is never signed and never charged.

## Response fields used
`feed, symbol, priceUsd, network, chainId, verifier, signer, report { feedId, value, decimals, observedAt, expiresAt, metaHash }, signature, digest`. `value` is `priceUsd` scaled by `10^decimals`; `value`, `observedAt` and `expiresAt` are decimal strings. Reports also carry ML-DSA-65 and SLH-DSA post-quantum co-signatures (`pq`); this plugin does not verify those.

## Verification (local, no extra paid call)
Blockchain IQ publishes the recipe at `/api/x402/v1/oracle/keys` (`howToVerify`): a report is valid when the ECDSA signature verifies against `BIQVerifier` on Base, "on-chain or by recovering `ecdsa.signer` from the EIP-712 digest". There is no separate verify endpoint, so the plugin does the second form locally:

1. Fetch `oracle-keys` (free) before paying; fail before spending if unavailable.
2. EIP-712 domain `{ name: "BIQ Oracle", version: "1", chainId: 8453, verifyingContract: <verifier from keys> }`, type `Report(bytes32 feedId,int256 value,uint8 decimals,uint64 observedAt,uint64 expiresAt,bytes32 metaHash)`. The verifier's `eip712Domain()` and `hashReport` on Base were compared with this (see the live test in `test/oracle.test.js`).
3. The signature must be canonical (`v` is 27 or 28, `s` in the lower half of the curve order, as OpenZeppelin's ECDSA used by `BIQVerifier` requires). The recovered address must equal Blockchain IQ's pinned signer (`0x92AA...f681`) and the published signer, and the keys endpoint must report the pinned verifier (`0x1ab6...d330`). The pins are built in so that a compromised or spoofed keys endpoint cannot vouch for itself. `BIQ_ORACLE_SIGNER` / `BIQ_ORACLE_VERIFIER` override them; the result is then labelled `VERIFIED (signer not pinned)`.
4. The window must be positive and at most 48 hours, the report not expired, and `observedAt` not more than 5 minutes ahead (the same rules `BIQVerifier` applies).
5. If the response also carries `priceUsd`, `digest` or `verifier`, they must be consistent with the signed report.
6. The `feed` label must hash (`keccak256`, as documented in `BIQVerifier`) to the signed `feedId`, and for a purchased price it must be the requested symbol's feed (`BIQ_PRICE_BASE:<symbol>/USD`). The value and feed the action shows come from the signed report, never from the unsigned `priceUsd` or `feed` fields.
7. With `BIQ_RPC_URL` set, `BIQVerifier.isValid(report, signature)` must return true (read-only `eth_call`).

The action returns `success: false` and text starting `NOT VERIFIED` when any check fails; the full check list is in `data.verification`.

## BLOCKCHAINIQ_VERIFY_REPORT
Free (it only uses `oracle-keys` when the catalogue lists it as free). Pass the `data` object of a signed price (or `{ report, signature }`) as `options.data` or `message.content.data`. It runs the same checks and never pays.
