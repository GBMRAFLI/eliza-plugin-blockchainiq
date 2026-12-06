// ElizaOS plugin for Blockchain IQ's x402 API.
import { getBrief, getEventRisk, getOraclePrice, getOracleKeys } from "./client.js";
import { pickSymbol, parseKeys, verifyOracleReport, createReadContract, ORACLE_SYMBOLS } from "./oracle.js";

const SETTINGS = ["BIQ_PRIVATE_KEY", "BIQ_SIGNER_MODULE", "BIQ_BASE_URL", "BIQ_MAX_USD", "BIQ_PARTNER_TAG", "BIQ_RPC_URL", "BIQ_ORACLE_SIGNER"];
const envFrom = (runtime) => ({
  ...process.env,
  ...Object.fromEntries(SETTINGS.map((k) => [k, runtime?.getSetting?.(k)]).filter(([, v]) => v)),
});

const fmtBrief = (d) => (d.assets ?? d.prices ?? []).map((a) => `${a.symbol ?? a.asset}: ${a.price ?? a.priceUsd}`).join(", ") || JSON.stringify(d).slice(0, 800);
const hasSigner = (runtime) => Boolean(envFrom(runtime).BIQ_PRIVATE_KEY || envFrom(runtime).BIQ_SIGNER_MODULE);

export const briefAction = {
  name: "BLOCKCHAINIQ_BRIEF",
  similes: ["CRYPTO_BRIEF", "MARKET_BRIEF"],
  description: "Buy a Blockchain IQ market brief (BTC/ETH/SOL/XRP, next-48h events, risk flags) via x402. Price comes from the live catalogue.",
  validate: async (runtime) => hasSigner(runtime),
  handler: async (runtime, message, state, options = {}, callback) => {
    const out = await getBrief({ env: envFrom(runtime), ...options });
    const text = `Market brief: ${fmtBrief(out.data)}` + (out.settlement?.transaction ? ` (tx ${out.settlement.transaction})` : "");
    await callback?.({ text, content: out });
    return { success: true, text, data: out };
  },
  examples: [[{ name: "{{user}}", content: { text: "Give me a crypto market brief" } },
              { name: "{{agent}}", content: { text: "Fetching the brief.", actions: ["BLOCKCHAINIQ_BRIEF"] } }]],
};

export const eventRiskAction = {
  name: "BLOCKCHAINIQ_EVENT_RISK",
  similes: ["MACRO_CALENDAR", "EVENT_RISK"],
  description: "Buy a Blockchain IQ event-risk calendar (next 7 days) via x402. Price comes from the live catalogue.",
  validate: briefAction.validate,
  handler: async (runtime, message, state, options = {}, callback) => {
    const out = await getEventRisk(options.days ?? 7, { env: envFrom(runtime), ...options });
    const text = `Event risk: ${JSON.stringify(out.data).slice(0, 800)}`;
    await callback?.({ text, content: out });
    return { success: true, text, data: out };
  },
  examples: [[{ name: "{{user}}", content: { text: "What macro events are coming this week?" } },
              { name: "{{agent}}", content: { text: "Checking event risk.", actions: ["BLOCKCHAINIQ_EVENT_RISK"] } }]],
};

async function verifyWith(env, data, opts) {
  const keysOut = opts.keys ?? parseKeys((await getOracleKeys({ env, ...opts })).data);
  const readContract = opts.readContract ?? (env.BIQ_RPC_URL ? await createReadContract(env.BIQ_RPC_URL) : undefined);
  return verifyOracleReport(data, keysOut, { readContract, expectedSigner: env.BIQ_ORACLE_SIGNER, now: opts.now });
}
const summary = (v) => `${v.valid ? "VERIFIED" : `NOT VERIFIED (${v.reasons.join(", ") || "unknown"})`}; signer ${v.signer}; ` +
  `expires ${v.expiresAt}; on-chain check ${v.checks.onChain === null ? "not run (set BIQ_RPC_URL)" : v.checks.onChain ? "passed" : "failed"}`;

export const signedPriceAction = {
  name: "BLOCKCHAINIQ_SIGNED_PRICE",
  similes: ["BIQ_SIGNED_PRICE", "SIGNED_ORACLE_PRICE", "BIQ_ORACLE_PRICE"],
  description: `Buy one BIQ Signed Oracle price on Base (symbol such as ${ORACLE_SYMBOLS.join(" or ")}) as an EIP-712 signed report and verify its signature. Price comes from the live catalogue; Blockchain IQ never charges for a value it declines to sign.`,
  validate: async (runtime) => hasSigner(runtime),
  handler: async (runtime, message, state, options = {}, callback) => {
    const env = envFrom(runtime);
    const symbol = pickSymbol(options, message);
    if (!symbol) throw new Error(`BLOCKCHAINIQ_SIGNED_PRICE needs a symbol (for example ${ORACLE_SYMBOLS.join(" or ")})`);
    // Free key lookup first: if it is unavailable, fail before anything is paid.
    const keys = parseKeys((await getOracleKeys({ env, ...options })).data);
    const out = await getOraclePrice(symbol, { env, ...options });
    const verification = await verifyWith(env, out.data, { ...options, keys });
    const text = `Signed price ${out.data.symbol ?? symbol}: $${out.data.priceUsd} - ${summary(verification)}` + (out.settlement?.transaction ? ` (tx ${out.settlement.transaction})` : "");
    const result = { ...out, verification };
    await callback?.({ text, content: result });
    return { success: verification.valid, text, data: result };
  },
  examples: [[{ name: "{{user}}", content: { text: "Get a signed oracle price for cbBTC" } },
              { name: "{{agent}}", content: { text: "Buying and verifying a signed cbBTC price.", actions: ["BLOCKCHAINIQ_SIGNED_PRICE"] } }]],
};

export const verifyReportAction = {
  name: "BLOCKCHAINIQ_VERIFY_REPORT",
  similes: ["VERIFY_BIQ_REPORT", "VERIFY_ORACLE_REPORT", "CHECK_SIGNED_REPORT"],
  description: "Verify a BIQ Signed Oracle report already held (report + signature): EIP-712 signature against the published signer, validity window, optional on-chain BIQVerifier check. Free, pays nothing.",
  validate: async () => true,
  handler: async (runtime, message, state, options = {}, callback) => {
    const env = envFrom(runtime);
    const data = options.data ?? message?.content?.data ?? (options.report ? options : message?.content?.report ? message.content : null);
    if (!data?.report || !data?.signature) throw new Error("BLOCKCHAINIQ_VERIFY_REPORT needs { report, signature } (the data object from a signed price)");
    const verification = await verifyWith(env, data, options);
    const text = `Report ${summary(verification)}`;
    await callback?.({ text, content: { verification } });
    return { success: verification.valid, text, data: { verification } };
  },
  examples: [[{ name: "{{user}}", content: { text: "Check that this signed price report is genuine" } },
              { name: "{{agent}}", content: { text: "Verifying the report signature.", actions: ["BLOCKCHAINIQ_VERIFY_REPORT"] } }]],
};

export const blockchainIqPlugin = {
  name: "blockchainiq",
  description: "Pay-per-call crypto market data and a signed price oracle from Blockchain IQ over x402 (USDC on Base).",
  actions: [briefAction, eventRiskAction, signedPriceAction, verifyReportAction],
};
export default blockchainIqPlugin;
