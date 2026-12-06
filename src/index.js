// ElizaOS plugin for Blockchain IQ's x402 API.
import { getBrief, getEventRisk, getOraclePrice, getOracleKeys } from "./client.js";
import { pickSymbol, parseKeys, verifyOracleReport, createReadContract, assertPinSettings, ORACLE_SYMBOLS } from "./oracle.js";

const SETTINGS = ["BIQ_PRIVATE_KEY", "BIQ_SIGNER_MODULE", "BIQ_BASE_URL", "BIQ_MAX_USD", "BIQ_MAX_USD_PER_HOUR", "BIQ_MAX_USD_PER_DAY",
  "BIQ_PARTNER_TAG", "BIQ_RPC_URL", "BIQ_ORACLE_SIGNER", "BIQ_ORACLE_VERIFIER"];
// Per-call options a caller (for example an LLM-chosen action input) may set. Everything else is dropped: env, base URL, signer,
// payment fetcher and clock come only from plugin settings or from createBlockchainIqPlugin(deps).
const ALLOWED_OPTIONS = ["symbol", "days", "data", "report", "signature"];
const safeOptions = (o) => Object.fromEntries(Object.entries(o && typeof o === "object" ? o : {}).filter(([k]) => ALLOWED_OPTIONS.includes(k)));
// Dependencies the host program (or a test) may inject; never reachable from per-call options.
const DEP_KEYS = ["baseUrl", "baseFetch", "payFetch", "catalogueFetch", "account", "budget", "now", "readContract", "timeoutMs", "partnerTag"];
const pickDeps = (d) => Object.fromEntries(Object.entries(d ?? {}).filter(([k]) => DEP_KEYS.includes(k)));
const envFrom = (runtime) => ({
  ...process.env,
  ...Object.fromEntries(SETTINGS.map((k) => [k, runtime?.getSetting?.(k)]).filter(([, v]) => v)),
});

const fmtBrief = (d) => (d.assets ?? d.prices ?? []).map((a) => `${a.symbol ?? a.asset}: ${a.price ?? a.priceUsd}`).join(", ") || JSON.stringify(d).slice(0, 800);
const hasSigner = (runtime) => Boolean(envFrom(runtime).BIQ_PRIVATE_KEY || envFrom(runtime).BIQ_SIGNER_MODULE);

const ACTION_META = {
  brief: { name: "BLOCKCHAINIQ_BRIEF", similes: ["CRYPTO_BRIEF", "MARKET_BRIEF"],
    description: "Buy a Blockchain IQ market brief (BTC/ETH/SOL/XRP, next-48h events, risk flags) via x402. Price comes from the live catalogue; paid calls are limited by BIQ_MAX_USD, BIQ_MAX_USD_PER_HOUR and BIQ_MAX_USD_PER_DAY.",
    examples: [[{ name: "{{user}}", content: { text: "Give me a crypto market brief" } }, { name: "{{agent}}", content: { text: "Fetching the brief.", actions: ["BLOCKCHAINIQ_BRIEF"] } }]] },
  eventRisk: { name: "BLOCKCHAINIQ_EVENT_RISK", similes: ["MACRO_CALENDAR", "EVENT_RISK"],
    description: "Buy a Blockchain IQ event-risk calendar (next 7 days) via x402. Price comes from the live catalogue; paid calls are limited by BIQ_MAX_USD, BIQ_MAX_USD_PER_HOUR and BIQ_MAX_USD_PER_DAY.",
    examples: [[{ name: "{{user}}", content: { text: "What macro events are coming this week?" } }, { name: "{{agent}}", content: { text: "Checking event risk.", actions: ["BLOCKCHAINIQ_EVENT_RISK"] } }]] },
};

/** Build the plugin. `deps` (baseUrl, payFetch, account, budget, now, readContract, ...) is for the host program or tests, never for per-call options. */
export function createBlockchainIqPlugin(deps = {}) {
  const d = pickDeps(deps);

  async function verifyWith(env, data, { symbol } = {}) {
    const keys = parseKeys((await getOracleKeys({ env, ...d })).data);
    const readContract = d.readContract ?? (env.BIQ_RPC_URL ? await createReadContract(env.BIQ_RPC_URL) : undefined);
    return verifyOracleReport(data, keys, { readContract, expectedSigner: env.BIQ_ORACLE_SIGNER, expectedVerifier: env.BIQ_ORACLE_VERIFIER, now: d.now, expectedSymbol: symbol });
  }
  const label = (v) => (!v.valid ? "NOT VERIFIED" + ` (${v.reasons.join(", ") || "unknown"})` : v.pinned ? "VERIFIED" : "VERIFIED (signer not pinned)");
  const summary = (v) => `${label(v)}; signer ${v.signer}; expires ${v.expiresAt}; on-chain check ${v.checks.onChain === null ? "not run (set BIQ_RPC_URL)" : v.checks.onChain ? "passed" : "failed"}`;

  const briefAction = {
    ...ACTION_META.brief,
    validate: async (runtime) => hasSigner(runtime),
    handler: async (runtime, message, state, options = {}, callback) => {
      const out = await getBrief({ env: envFrom(runtime), ...d });
      const text = `Market brief: ${fmtBrief(out.data)}` + (out.settlement?.transaction ? ` (tx ${out.settlement.transaction})` : "");
      await callback?.({ text, content: out });
      return { success: true, text, data: out };
    },
  };
  const eventRiskAction = {
    ...ACTION_META.eventRisk,
    validate: briefAction.validate,
    handler: async (runtime, message, state, options = {}, callback) => {
      const days = safeOptions(options).days ?? 7;
      const out = await getEventRisk(days, { env: envFrom(runtime), ...d });
      const text = `Event risk: ${JSON.stringify(out.data).slice(0, 800)}`;
      await callback?.({ text, content: out });
      return { success: true, text, data: out };
    },
  };
  const signedPriceAction = {
    name: "BLOCKCHAINIQ_SIGNED_PRICE",
    similes: ["BIQ_SIGNED_PRICE", "SIGNED_ORACLE_PRICE", "BIQ_ORACLE_PRICE"],
    description: `Buy one BIQ Signed Oracle price on Base (symbol such as ${ORACLE_SYMBOLS.join(" or ")}) as an EIP-712 signed report and verify its signature against the pinned Blockchain IQ signer. Price comes from the live catalogue and every paid call counts against BIQ_MAX_USD_PER_HOUR and BIQ_MAX_USD_PER_DAY; Blockchain IQ never charges for a value it declines to sign.`,
    validate: async (runtime) => hasSigner(runtime),
    handler: async (runtime, message, state, options = {}, callback) => {
      const env = envFrom(runtime), opts = safeOptions(options);
      const symbol = pickSymbol(opts, message);
      if (!symbol) throw new Error(`BLOCKCHAINIQ_SIGNED_PRICE needs a symbol (for example ${ORACLE_SYMBOLS.join(" or ")})`);
      assertPinSettings(env); // a malformed pin must fail before anything is paid
      // Free key lookup first: if it is unavailable, fail before anything is paid.
      parseKeys((await getOracleKeys({ env, ...d })).data);
      const out = await getOraclePrice(symbol, { env, ...d });
      const verification = await verifyWith(env, out.data, { symbol });
      const tx = out.settlement?.transaction ? ` (tx ${out.settlement.transaction})` : "";
      // The value and feed shown come from the signed report, never from the unsigned priceUsd/feed fields.
      const text = verification.valid
        ? `Signed price ${verification.feed ?? `feedId ${verification.feedId}`}: $${verification.value} - ${summary(verification)}${tx}`
        : `Signed price report for ${symbol} failed verification (reported value $${verification.value}, do not rely on it) - ${summary(verification)}${tx}`;
      const result = { ...out, verification };
      await callback?.({ text, content: result });
      return { success: verification.valid, text, data: result };
    },
    examples: [[{ name: "{{user}}", content: { text: "Get a signed oracle price for cbBTC" } },
                { name: "{{agent}}", content: { text: "Buying and verifying a signed cbBTC price.", actions: ["BLOCKCHAINIQ_SIGNED_PRICE"] } }]],
  };
  const verifyReportAction = {
    name: "BLOCKCHAINIQ_VERIFY_REPORT",
    similes: ["VERIFY_BIQ_REPORT", "VERIFY_ORACLE_REPORT", "CHECK_SIGNED_REPORT"],
    description: "Verify a BIQ Signed Oracle report already held (report + signature): EIP-712 signature against the pinned Blockchain IQ signer, validity window, optional on-chain BIQVerifier check. Free, pays nothing.",
    validate: async () => true,
    handler: async (runtime, message, state, options = {}, callback) => {
      const env = envFrom(runtime), opts = safeOptions(options);
      const data = opts.data ?? message?.content?.data ?? (opts.report ? opts : message?.content?.report ? message.content : null);
      if (!data?.report || !data?.signature) throw new Error("BLOCKCHAINIQ_VERIFY_REPORT needs { report, signature } (the data object from a signed price)");
      const verification = await verifyWith(env, data);
      const text = `Report ${summary(verification)}`;
      await callback?.({ text, content: { verification } });
      return { success: verification.valid, text, data: { verification } };
    },
    examples: [[{ name: "{{user}}", content: { text: "Check that this signed price report is genuine" } },
                { name: "{{agent}}", content: { text: "Verifying the report signature.", actions: ["BLOCKCHAINIQ_VERIFY_REPORT"] } }]],
  };
  return {
    name: "blockchainiq",
    description: "Pay-per-call crypto market data and a signed price oracle from Blockchain IQ over x402 (USDC on Base).",
    actions: [briefAction, eventRiskAction, signedPriceAction, verifyReportAction],
  };
}

export const blockchainIqPlugin = createBlockchainIqPlugin();
const byName = (n) => blockchainIqPlugin.actions.find((a) => a.name === n);
export const briefAction = byName("BLOCKCHAINIQ_BRIEF");
export const eventRiskAction = byName("BLOCKCHAINIQ_EVENT_RISK");
export const signedPriceAction = byName("BLOCKCHAINIQ_SIGNED_PRICE");
export const verifyReportAction = byName("BLOCKCHAINIQ_VERIFY_REPORT");
export default blockchainIqPlugin;
