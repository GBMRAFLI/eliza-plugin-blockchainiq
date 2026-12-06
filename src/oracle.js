// BIQ Signed Oracle: report parsing and verification. Verification never signs, pays or sends a transaction.
// Verification recipe is Blockchain IQ's own (GET /api/x402/v1/oracle/keys -> howToVerify): the report is valid when the
// EIP-712 ECDSA signature recovers to the published signer (what the BIQVerifier contract on Base checks as well).
import { recoverTypedDataAddress, hashTypedData, keccak256, toBytes } from "viem";

export const ORACLE_SYMBOLS = ["cbBTC", "WETH"]; // the examples the catalogue gives; the API accepts a "Token symbol on Base"
export const EIP712_DOMAIN_NAME = "BIQ Oracle";
export const EIP712_DOMAIN_VERSION = "1";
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
  if (!d || !ADDR.test(d.ecdsa?.signer) || !ADDR.test(d.verifier) || d.chainId !== 8453) throw new Error("unexpected oracle keys response");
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

/**
 * Verify a signed report. `data` is the API's `data` object ({ report, signature, priceUsd?, digest?, verifier? }) or { report, signature }.
 * Gating checks: signature recovers to the published signer, validity window, not expired, optional digest/value/verifier consistency,
 * and BIQVerifier.isValid when a readContract is supplied. Post-quantum co-signatures are not checked here.
 */
export async function verifyOracleReport(data, keys, { readContract, now = Date.now(), expectedSigner } = {}) {
  const reasons = [];
  const sig = data?.signature;
  if (typeof sig !== "string" || !SIG.test(sig)) throw new Error("malformed signature");
  const r = toReport(data.report);
  const message = r;
  const domain = { name: EIP712_DOMAIN_NAME, version: EIP712_DOMAIN_VERSION, chainId: keys.chainId, verifyingContract: keys.verifier };
  const recovered = await recoverTypedDataAddress({ domain, types: REPORT_TYPES, primaryType: "Report", message, signature: sig }).catch(() => null);
  const digest = hashTypedData({ domain, types: REPORT_TYPES, primaryType: "Report", message });
  const lc = (a) => String(a).toLowerCase();
  const nowSec = Math.floor(now / 1000);
  const c = {
    signatureRecovers: Boolean(recovered),
    signerIsPublished: Boolean(recovered) && lc(recovered) === lc(keys.signer),
    signerIsPinned: expectedSigner ? Boolean(recovered) && lc(recovered) === lc(expectedSigner) : null,
    verifierMatches: data.verifier === undefined ? null : lc(data.verifier) === lc(keys.verifier),
    digestMatches: data.digest === undefined ? null : lc(data.digest) === lc(digest),
    valueMatchesPrice: data.priceUsd === undefined ? null : scaled(r.value, r.decimals) === trimZeros(String(data.priceUsd)),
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
  return {
    valid: Object.values(c).every((v) => v !== false),
    checks: c, reasons, signer: recovered, digest,
    value: scaled(r.value, r.decimals),
    observedAt: new Date(Number(r.observedAt) * 1000).toISOString(),
    expiresAt: new Date(Number(r.expiresAt) * 1000).toISOString(),
    // informational only: BIQVerifier documents feedId as keccak256 of the feed name
    feedIdMatchesFeed: typeof data.feed === "string" ? lc(keccak256(toBytes(data.feed))) === lc(r.feedId) : null,
    postQuantum: "not checked (ML-DSA-65 and SLH-DSA co-signatures are not verified by this plugin)",
  };
}
