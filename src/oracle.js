// BIQ Signed Oracle: report parsing and verification. Verification never signs, pays or sends a transaction.
// Verification recipe is Blockchain IQ's own (GET /api/x402/v1/oracle/keys -> howToVerify): the report is valid when the
// EIP-712 ECDSA signature recovers to the published signer (what the BIQVerifier contract on Base checks as well).
import { recoverTypedDataAddress, hashTypedData, keccak256, toBytes } from "viem";

export const ORACLE_SYMBOLS = ["cbBTC", "WETH"]; // the examples the catalogue gives; the API accepts a "Token symbol on Base"
export const EIP712_DOMAIN_NAME = "BIQ Oracle";
export const EIP712_DOMAIN_VERSION = "1";
// Blockchain IQ's published signer and BIQVerifier on Base (from /oracle/keys and the verified BIQVerifier source). Reports are checked
// against these by default; the keys endpoint is only trusted when it agrees. Override with BIQ_ORACLE_SIGNER / BIQ_ORACLE_VERIFIER.
export const BIQ_SIGNER = "0x92AACe6225d11efCa7eCc47e247C588C8B4Ef681";
export const BIQ_VERIFIER = "0x1ab62916a7978d7d700930bc9176533ce16bd330";
const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const MAX_WINDOW_SECONDS = 48 * 3600; // BIQVerifier.MAX_WINDOW
const FUTURE_TOLERANCE_SECONDS = 300; // BIQVerifier allows 5 minutes of clock difference

export const REPORT_TYPES = {
  Report: [
    { name: "feedId", type: "bytes32" }, { name: "value", type: "int256" }, { name: "decimals", type: "uint8" },
    { name: "observedAt", type: "uint64" }, { name: "expiresAt", type: "uint64" }, { name: "metaHash", type: "bytes32" },
  ],
};
export const VERIFIER_ABI = [{ type: "function", name: "isValid", stateMutability: "view",
  inputs: [{ name: "r", type: "tuple", components: REPORT_TYPES.Report }, { name: "signature", type: "bytes" }],
  outputs: [{ name: "", type: "bool" }] }];

export const feedName = (symbol) => `BIQ_PRICE_BASE:${symbol}/USD`;
const HEX32 = /^0x[0-9a-fA-F]{64}$/, ADDR = /^0x[0-9a-fA-F]{40}$/, SIG = /^0x[0-9a-fA-F]{130}$/, DEC = /^-?\d{1,78}$/;

/** Pick a supported token symbol from options or message text; null when none. */
export function pickSymbol(options = {}, message) {
  const given = options.symbol;
  if (given !== undefined) {
    if (typeof given !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(given)) throw new Error("Invalid symbol");
    return ORACLE_SYMBOLS.find((s) => s.toLowerCase() === given.toLowerCase()) ?? given;
  }
  const text = String(message?.content?.text ?? "");
  return ORACLE_SYMBOLS.find((s) => new RegExp(`\\b${s}\\b`, "i").test(text)) ?? null;
}

/** Typed report from the API's decimal strings; throws on anything malformed. */
export function toReport(r) {
  if (!r || !HEX32.test(r.feedId) || !HEX32.test(r.metaHash) || !DEC.test(String(r.value)) || !DEC.test(String(r.observedAt))
    || !DEC.test(String(r.expiresAt)) || !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) throw new Error("malformed report");
  return { feedId: r.feedId, value: BigInt(r.value), decimals: r.decimals, observedAt: BigInt(r.observedAt), expiresAt: BigInt(r.expiresAt), metaHash: r.metaHash };
}

/** Parse /oracle/keys data: the signer and verifier a buyer checks against. */
export function parseKeys(d) {
  if (!d || !ADDR.test(d.ecdsa?.signer) || !ADDR.test(d.verifier) || /^0x0{40}$/.test(d.ecdsa.signer) || /^0x0{40}$/.test(d.verifier) || d.chainId !== 8453) throw new Error("unexpected oracle keys response");
  return { signer: d.ecdsa.signer, verifier: d.verifier, chainId: d.chainId, postQuantumKeys: d.postQuantum?.keys ?? [] };
}

const trimZeros = (s) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
function scaled(value, decimals) {
  const neg = value < 0n, s = (neg ? -value : value).toString().padStart(decimals + 1, "0");
  return trimZeros(`${neg ? "-" : ""}${decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s}`);
}

/** Build a viem readContract bound to BIQ_RPC_URL (opt-in on-chain check). */
export async function createReadContract(rpcUrl) {
  const { createPublicClient, http } = await import("viem");
  const { base } = await import("viem/chains");
  const client = createPublicClient({ chain: base, transport: http(rpcUrl, { timeout: 10000 }) });
  return (args) => client.readContract(args);
}

/** Throws on a malformed BIQ_ORACLE_SIGNER / BIQ_ORACLE_VERIFIER. Called before anything is paid, so a typo never costs money. */
export function assertPinSettings(env = {}) {
  for (const n of ["BIQ_ORACLE_SIGNER", "BIQ_ORACLE_VERIFIER"]) if (env[n] !== undefined && !ADDR.test(env[n])) throw new Error(`Invalid ${n} (expected a 0x address)`);
}

/** Canonical ECDSA form only: v in {27,28} and s in the lower half of the curve order (what OpenZeppelin's ECDSA, used by BIQVerifier, accepts). */
function canonicalSignature(sig) {
  const v = parseInt(sig.slice(130, 132), 16), s = BigInt("0x" + sig.slice(66, 130));
  return (v === 27 || v === 28) && s > 0n && s <= SECP256K1_N / 2n;
}

/**
 * Verify a signed report. `data` is the API's `data` object ({ report, signature, feed?, priceUsd?, digest?, verifier? }) or { report, signature }.
 * Gating checks: canonical signature; signer and verifier equal the pinned BIQ addresses (or the BIQ_ORACLE_* overrides) and the keys
 * endpoint; validity window; not expired; digest/value/verifier consistency when supplied; the feed label (when supplied) hashes to the
 * signed feedId, and equals the requested symbol's feed when `expectedSymbol` is given; BIQVerifier.isValid when a readContract is supplied.
 * `pinned` is true only when signer and verifier are the built-in BIQ addresses. Post-quantum co-signatures are not checked here.
 */
export async function verifyOracleReport(data, keys, { readContract, now = Date.now(), expectedSigner = BIQ_SIGNER, expectedVerifier = BIQ_VERIFIER, expectedSymbol } = {}) {
  const reasons = [];
  const sig = data?.signature;
  if (typeof sig !== "string" || !SIG.test(sig)) throw new Error("malformed signature");
  assertPinSettings({ BIQ_ORACLE_SIGNER: expectedSigner, BIQ_ORACLE_VERIFIER: expectedVerifier });
  const r = toReport(data.report);
  const lc = (a) => String(a).toLowerCase();
  const canonical = canonicalSignature(sig);
  const domain = { name: EIP712_DOMAIN_NAME, version: EIP712_DOMAIN_VERSION, chainId: keys.chainId, verifyingContract: keys.verifier };
  const recovered = canonical ? await recoverTypedDataAddress({ domain, types: REPORT_TYPES, primaryType: "Report", message: r, signature: sig }).catch(() => null) : null;
  const digest = hashTypedData({ domain, types: REPORT_TYPES, primaryType: "Report", message: r });
  const nowSec = Math.floor(now / 1000);
  const feedHashMatches = typeof data.feed === "string" ? lc(keccak256(toBytes(data.feed))) === lc(r.feedId) : null;
  const c = {
    signatureCanonical: canonical,
    signatureRecovers: Boolean(recovered),
    signerIsPublished: Boolean(recovered) && lc(recovered) === lc(keys.signer),
    signerIsPinned: Boolean(recovered) && lc(recovered) === lc(expectedSigner),
    verifierIsPinned: lc(keys.verifier) === lc(expectedVerifier),
    verifierMatches: data.verifier === undefined ? null : lc(data.verifier) === lc(keys.verifier),
    digestMatches: data.digest === undefined ? null : lc(data.digest) === lc(digest),
    valueMatchesPrice: data.priceUsd === undefined ? null : scaled(r.value, r.decimals) === trimZeros(String(data.priceUsd)),
    feedIdMatchesFeed: expectedSymbol && feedHashMatches === null ? false : feedHashMatches,
    feedIsRequested: expectedSymbol ? typeof data.feed === "string" && lc(data.feed) === lc(feedName(expectedSymbol)) : null,
    windowOk: r.expiresAt > r.observedAt && r.expiresAt - r.observedAt <= BigInt(MAX_WINDOW_SECONDS),
    notExpired: r.expiresAt > BigInt(nowSec),
    notFromFuture: r.observedAt <= BigInt(nowSec + FUTURE_TOLERANCE_SECONDS),
    onChain: null,
  };
  if (typeof readContract === "function") {
    c.onChain = await readContract({ address: keys.verifier, abi: VERIFIER_ABI, functionName: "isValid", args: [r, sig] })
      .then((v) => v === true).catch((e) => { reasons.push(`on-chain check failed: ${e?.shortMessage ?? e?.message ?? e}`); return false; });
  }
  for (const [k, v] of Object.entries(c)) if (v === false) reasons.push(k);
  const valid = Object.values(c).every((v) => v !== false);
  return {
    valid,
    pinned: valid && lc(recovered) === lc(BIQ_SIGNER) && lc(keys.verifier) === lc(BIQ_VERIFIER),
    checks: c, reasons, signer: recovered, digest,
    // everything below comes from the signed report (feed is shown only when it hashes to the signed feedId)
    value: scaled(r.value, r.decimals),
    feedId: r.feedId,
    feed: feedHashMatches ? data.feed : null,
    observedAt: new Date(Number(r.observedAt) * 1000).toISOString(),
    expiresAt: new Date(Number(r.expiresAt) * 1000).toISOString(),
    feedIdMatchesFeed: feedHashMatches,
    postQuantum: "not checked (ML-DSA-65 and SLH-DSA co-signatures are not verified by this plugin)",
  };
}
