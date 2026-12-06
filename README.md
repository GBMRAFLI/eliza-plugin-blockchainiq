# plugin-blockchainiq (ElizaOS)

ElizaOS plugin that gives an agent pay-per-call crypto data from [Blockchain IQ](https://www.blockchainiq.co) over [x402](https://x402.org), paid in USDC on Base. No account, no API key.

Endpoints and prices are read at runtime from the live catalogue, [`https://www.blockchainiq.co/api/x402/v1`](https://www.blockchainiq.co/api/x402/v1), so this plugin carries no price list. If the catalogue is unreachable the call fails with a clear error; it never falls back to old prices.

Actions:
- `BLOCKCHAINIQ_BRIEF` - market brief: BTC/ETH/SOL/XRP prices and moves, next-48h events, risk flags (catalogue id `brief`).
- `BLOCKCHAINIQ_EVENT_RISK` - dated macro/crypto events, 7 days ahead (`event-risk`).
- `BLOCKCHAINIQ_SIGNED_PRICE` - one BIQ Signed Oracle price on Base (for example `cbBTC` or `WETH`) as an EIP-712 signed report, verified before it is returned (`oracle-price`).
- `BLOCKCHAINIQ_VERIFY_REPORT` - free: verify a signed report you already hold (`oracle-keys`, no payment).

See [docs/oracle.md](docs/oracle.md) for the signed oracle and how verification works, and [docs/partner-tag.md](docs/partner-tag.md) for the Listing Partner tag.

## Use
```js
import blockchainIqPlugin from "plugin-blockchainiq";
export const character = { name: "Analyst", plugins: [blockchainIqPlugin], settings: { secrets: { BIQ_PRIVATE_KEY: process.env.BIQ_PRIVATE_KEY } } };
```
Settings are read via `runtime.getSetting` first, then the environment.

## Safety: use a dedicated wallet with a small balance
Paid actions can be triggered by anything the agent reads, including untrusted chat messages. Treat the wallet behind `BIQ_PRIVATE_KEY` / `BIQ_SIGNER_MODULE` as spendable by that input: **use a dedicated wallet that holds only a small USDC balance** (a few dollars), never a main or treasury wallet.

The plugin enforces these limits before anything is signed (in memory, per process, so a restart resets the totals; the wallet balance is the real ceiling):
- per call: `BIQ_MAX_USD` (default $0.06), and never more than the catalogue price of that resource;
- rolling budget: `BIQ_MAX_USD_PER_HOUR` (default $0.10) and `BIQ_MAX_USD_PER_DAY` (default $0.50), shared by every paid action. A call that would exceed either is refused with nothing signed.
- payments go only to the `payTo` address the catalogue lists for Base, in USDC on Base, with an authorization valid for at most 600 seconds; redirects are never followed; `BIQ_BASE_URL` must be https.

## Configuration (never commit keys)
| Setting | Purpose |
|---|---|
| `BIQ_PRIVATE_KEY` | Hex private key of a Base wallet holding a little USDC |
| `BIQ_SIGNER_MODULE` | Alternative: path to an ES module exporting a viem `account` (or async factory), e.g. a remote/KMS signer |
| `BIQ_MAX_USD` | Per-call spend cap in dollars (default 0.06; plain decimals only such as `0.06`, anything else is refused). A resource listed above the cap is refused before anything is signed, and a call never pays more than the catalogue price |
| `BIQ_MAX_USD_PER_HOUR` | Rolling hourly budget across all paid actions (default 0.10) |
| `BIQ_MAX_USD_PER_DAY` | Rolling 24-hour budget across all paid actions (default 0.50) |
| `BIQ_BASE_URL` | Override API base / catalogue URL (default `https://www.blockchainiq.co/api/x402/v1`). Must be https (plain http only for localhost, for tests) |
| `BIQ_PARTNER_TAG` | Listing Partner tag sent as the `x-biq-partner` header on paid calls (default `gbmrafli`; `off` disables) |
| `BIQ_RPC_URL` | Optional Base RPC URL. When set, signed reports are also checked with `BIQVerifier.isValid` on Base (read-only `eth_call`) |
| `BIQ_ORACLE_SIGNER` | Optional override of the pinned oracle signer. By default reports must be signed by Blockchain IQ's published signer (`0x92AA...f681`); an override is reported as `VERIFIED (signer not pinned)` |
| `BIQ_ORACLE_VERIFIER` | Optional override of the pinned BIQVerifier address (default `0x1ab6...d330` on Base); an override is reported as `VERIFIED (signer not pinned)` |

## Make one paid call
```bash
npm install
npm run probe                               # unpaid: shows the 402 price, no signing
npm run probe -- oracle-price cbBTC         # same for the signed oracle
BIQ_PRIVATE_KEY=0x... BIQ_CONFIRM_PAID=yes npm run paid-call                    # brief
BIQ_PRIVATE_KEY=0x... BIQ_CONFIRM_PAID=yes npm run paid-call -- oracle-price cbBTC
```
`paid-call` prints the catalogue price and refuses to run without `BIQ_CONFIRM_PAID=yes`. It prints the data and the settlement (payer, network, transaction hash) from the `PAYMENT-RESPONSE` header.

## Tests
`npm test` runs against a local mock x402 server that serves a committed catalogue fixture (`test/fixtures/`), plus read-only live checks (an unpaid 402, the free oracle keys, and a Base `eth_call`); `SKIP_LIVE=1` skips those. No payment is made. `npm run check` syntax-checks the sources. `test/hardening.test.js` holds the security regression tests (budget, redirects, payTo/timeout, price binding, pinning, signature form, option whitelist).

Per-call action options are limited to `symbol`, `days`, `data`, `report` and `signature`; the environment, base URL, signer and fetchers come only from plugin settings, or from `createBlockchainIqPlugin({ ... })` for a host program.

## License
MIT
