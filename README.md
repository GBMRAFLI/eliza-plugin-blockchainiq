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

## Configuration (never commit keys)
| Setting | Purpose |
|---|---|
| `BIQ_PRIVATE_KEY` | Hex private key of a Base wallet holding a little USDC |
| `BIQ_SIGNER_MODULE` | Alternative: path to an ES module exporting a viem `account` (or async factory), e.g. a remote/KMS signer |
| `BIQ_MAX_USD` | Per-call spend cap in dollars (default 0.06). A resource listed above the cap is refused before anything is signed |
| `BIQ_BASE_URL` | Override API base / catalogue URL (default `https://www.blockchainiq.co/api/x402/v1`) |
| `BIQ_PARTNER_TAG` | Listing Partner tag sent as the `x-biq-partner` header on paid calls (default `gbmrafli`; `off` disables) |
| `BIQ_RPC_URL` | Optional Base RPC URL. When set, signed reports are also checked with `BIQVerifier.isValid` on Base (read-only `eth_call`) |
| `BIQ_ORACLE_SIGNER` | Optional: pin the expected oracle signer address instead of trusting the published key list alone |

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
`npm test` runs against a local mock x402 server that serves a committed catalogue fixture (`test/fixtures/`), plus read-only live checks (an unpaid 402, the free oracle keys, and a Base `eth_call`); `SKIP_LIVE=1` skips those. No payment is made. `npm run check` syntax-checks the sources.

## License
MIT
