// Minimal Blockchain IQ x402 client. Signer is pluggable; no keys in code.
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { DEFAULT_BASE_URL, getCatalogue, findResource, resourcePath, readCapped } from "./catalogue.js";

export { DEFAULT_BASE_URL };
export const PARTNER_HEADER = "X-BIQ-Partner";
export const DEFAULT_PARTNER_TAG = "gbmrafli";
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 30000;
export const DEFAULT_MAX_USD = 0.06; // per call
export const DEFAULT_MAX_USD_PER_HOUR = 0.1;
export const DEFAULT_MAX_USD_PER_DAY = 0.5;
export const MAX_PAYMENT_TIMEOUT_SECONDS = 600; // longest authorization validity this plugin will sign
const PAY_NETWORK = "eip155:8453";
const USDC_DECIMALS = 6;
const FREE_ONLY = new Set(["oracle-keys"]); // resources this plugin never pays for, whatever the catalogue says
const HOUR_MS = 3600 * 1000, DAY_MS = 24 * HOUR_MS;

/** Plain decimal dollars only ("0.06", "1"): no hex, exponent, sign or spaces. Unset -> fallback; anything else invalid throws. */
export function parseUsdSetting(raw, fallback, name) {
  if (raw === undefined || raw === null) return fallback;
  const t = String(raw);
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`Invalid ${name} ${JSON.stringify(t.slice(0, 20))}: use a plain decimal such as 0.06; nothing was paid`);
  return Number(t);
}
const micro = (usd) => Math.round(usd * 10 ** USDC_DECIMALS);

export class BudgetError extends Error { constructor(m) { super(m); this.name = "BudgetError"; } }

/** Rolling per-hour and per-day spend ledger (in memory, per process). reserve() checks and records in one synchronous step, so concurrent calls cannot overspend. */
export class SpendBudget {
  constructor({ now = Date.now } = {}) { this.now = now; this.entries = []; }
  spent(windowMs) { const t = this.now(); return this.entries.filter((e) => t - e.at < windowMs).reduce((a, e) => a + e.micro, 0) / 1e6; }
  reserve(usd, { perHour, perDay }, label = "payment") {
    const t = this.now(), amt = micro(usd);
    this.entries = this.entries.filter((e) => t - e.at < DAY_MS);
    const sum = (ms) => this.entries.filter((e) => t - e.at < ms).reduce((a, e) => a + e.micro, 0);
    if (sum(HOUR_MS) + amt > micro(perHour)) throw new BudgetError(`Blockchain IQ ${label} would exceed BIQ_MAX_USD_PER_HOUR ${perHour} (spent ${sum(HOUR_MS) / 1e6} in the last hour); nothing was paid`);
    if (sum(DAY_MS) + amt > micro(perDay)) throw new BudgetError(`Blockchain IQ ${label} would exceed BIQ_MAX_USD_PER_DAY ${perDay} (spent ${sum(DAY_MS) / 1e6} in the last 24 hours); nothing was paid`);
    const entry = { at: t, micro: amt }; this.entries.push(entry);
    return () => { this.entries = this.entries.filter((e) => e !== entry); }; // release: only when nothing was signed
  }
}
export const defaultBudget = new SpendBudget();

/** https only; plain http is accepted for loopback hosts (local tests). No credentials in the URL. */
export function checkBaseUrl(base) {
  let u; try { u = new URL(base); } catch { throw new Error("Invalid BIQ_BASE_URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error("BIQ_BASE_URL must be https (http is allowed only for localhost)");
  if (u.username || u.password) throw new Error("BIQ_BASE_URL must not contain credentials");
  return u;
}

/** Resolve a viem account: explicit > BIQ_SIGNER_MODULE (exports default/account) > BIQ_PRIVATE_KEY. */
export async function resolveAccount(env = process.env, explicit) {
  if (explicit) return explicit;
  if (env.BIQ_SIGNER_MODULE) {
    const m = await import(env.BIQ_SIGNER_MODULE);
    const a = m.account ?? m.default;
    return typeof a === "function" ? await a() : a;
  }
  if (env.BIQ_PRIVATE_KEY) {
    const { privateKeyToAccount } = await import("viem/accounts");
    return privateKeyToAccount(env.BIQ_PRIVATE_KEY);
  }
  throw new Error("No signer: set BIQ_PRIVATE_KEY or BIQ_SIGNER_MODULE");
}

/**
 * Listing Partner tag sent as the `x-biq-partner` request header (attribution only, never changes the price).
 * Setting BIQ_PARTNER_TAG overrides the default; "off" disables the header.
 */
export function resolvePartnerTag(env = process.env, explicit) {
  const raw = explicit ?? env.BIQ_PARTNER_TAG ?? DEFAULT_PARTNER_TAG;
  const tag = String(raw).trim();
  if (/^(off|none|false)$/i.test(tag)) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(tag)) throw new Error("Invalid BIQ_PARTNER_TAG (letters, digits, . _ - only; max 64)");
  return tag;
}

/**
 * x402 fetch that signs only for what the catalogue promised: at most `maxUsd`, to one of `payTo`, valid for at most MAX_PAYMENT_TIMEOUT_SECONDS.
 * Redirects are never followed. `state.signed` turns true once a payment header has been sent.
 */
export function createPayFetch(account, { maxUsd = DEFAULT_MAX_USD, baseFetch = fetch, payTo = [], state = {} } = {}) {
  const allowed = new Set(payTo.map((a) => String(a).toLowerCase()));
  const maxAtomic = BigInt(micro(maxUsd));
  const client = x402Client.fromConfig({
    schemes: [{ network: PAY_NETWORK, client: new ExactEvmScheme(account) }],
    spendControls: { maxAmountPerPayment: maxUsd.toFixed(USDC_DECIMALS) },
  });
  client.registerPolicy((_version, reqs) => reqs.filter((r) => r.network === PAY_NETWORK && allowed.has(String(r.payTo).toLowerCase())
    && /^\d+$/.test(String(r.amount)) && BigInt(r.amount) <= maxAtomic
    && Number.isInteger(r.maxTimeoutSeconds) && r.maxTimeoutSeconds > 0 && r.maxTimeoutSeconds <= MAX_PAYMENT_TIMEOUT_SECONDS));
  const guarded = (input, init) => {
    const req = new Request(input, { ...init, redirect: "manual" });
    if (req.headers.has("payment-signature") || req.headers.has("x-payment")) state.signed = true;
    return baseFetch(req);
  };
  return wrapFetchWithPayment(guarded, client);
}

const catalogueOpts = (opts, base) => ({ baseUrl: base, fetchImpl: opts.catalogueFetch ?? opts.fetchImpl ?? fetch, ...opts.catalogue });

/** Resolve a catalogue entry into a concrete URL on the configured API origin (host comes from baseUrl, path from the catalogue). */
export async function resolveResource(id, opts = {}) {
  const env = opts.env ?? process.env;
  const base = opts.baseUrl ?? env.BIQ_BASE_URL ?? DEFAULT_BASE_URL;
  checkBaseUrl(base);
  const catalogue = await getCatalogue(catalogueOpts(opts, base));
  const resource = findResource(catalogue, id);
  const qs = opts.query ? "?" + new URLSearchParams(opts.query) : "";
  return { base, resource, catalogue, url: `${new URL(base).origin}${resourcePath(resource, opts.pathParams)}${qs}` };
}

/** Call a catalogue resource by id. Paid resources go through x402 and carry the partner tag; free ones are a plain GET. Redirects are refused. */
export async function callResource(id = "brief", opts = {}) {
  const env = opts.env ?? process.env;
  const { resource, catalogue, url } = await resolveResource(id, opts);
  const paid = resource.priceUsd > 0;
  if (paid && FREE_ONLY.has(id)) throw new Error(`Blockchain IQ ${id} is listed at ${resource.price}; this plugin only uses it when free, so nothing was paid`);
  let doFetch = opts.baseFetch ?? fetch;
  const headers = { accept: "application/json" };
  let tag = null, release = null; const state = { signed: false };
  if (paid) {
    const cap = parseUsdSetting(env.BIQ_MAX_USD, DEFAULT_MAX_USD, "BIQ_MAX_USD");
    if (!(resource.priceUsd <= cap)) throw new Error(`Blockchain IQ ${id} costs ${resource.price}, above BIQ_MAX_USD ${cap}; nothing was paid`);
    const maxUsd = Math.min(cap, resource.priceUsd); // never more than the catalogue price
    const limits = { perHour: parseUsdSetting(env.BIQ_MAX_USD_PER_HOUR, DEFAULT_MAX_USD_PER_HOUR, "BIQ_MAX_USD_PER_HOUR"),
      perDay: parseUsdSetting(env.BIQ_MAX_USD_PER_DAY, DEFAULT_MAX_USD_PER_DAY, "BIQ_MAX_USD_PER_DAY") };
    const payTo = catalogue.paymentRails.filter((r) => r?.network === PAY_NETWORK && /^0x[0-9a-fA-F]{40}$/.test(r.payTo)).map((r) => r.payTo);
    if (!payTo.length) throw new Error(`Blockchain IQ catalogue lists no payTo for ${PAY_NETWORK}; nothing was paid`);
    tag = resolvePartnerTag(env, opts.partnerTag);
    if (tag) headers[PARTNER_HEADER] = tag;
    const injected = Boolean(opts.payFetch);
    doFetch = opts.payFetch ?? createPayFetch(await resolveAccount(env, opts.account), { maxUsd, baseFetch: opts.baseFetch, payTo, state });
    // Budget is checked and reserved here, synchronously, before anything can be signed.
    release = (opts.budget ?? defaultBudget).reserve(maxUsd, limits, id);
    if (injected) release = null; // an injected fetcher may sign: keep the reservation
  }
  let res;
  try {
    res = await doFetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs ?? RESPONSE_TIMEOUT_MS) });
  } catch (e) { if (release && !state.signed) release(); throw e; }
  if (res.status >= 300 && res.status < 400) { if (release && !state.signed) release(); throw new Error(`Blockchain IQ ${id}: redirect (HTTP ${res.status}) refused`); }
  if (!res.ok) { if (release && !state.signed) release(); throw new Error(`Blockchain IQ ${id}: HTTP ${res.status}`); }
  const body = JSON.parse(await readCapped(res, RESPONSE_MAX_BYTES, `Blockchain IQ ${id} response`));
  const hdr = res.headers.get("payment-response");
  return { data: body.data ?? body, settlement: hdr ? decodePaymentResponseHeader(hdr) : null,
    resource: { id: resource.id, price: resource.price, url }, partnerTag: tag };
}

export const getBrief = (opts) => callResource("brief", opts);
export const getEventRisk = (days = 7, opts = {}) => callResource("event-risk", { ...opts, query: { days } });
export const getOraclePrice = (symbol, opts = {}) => callResource("oracle-price", { ...opts, pathParams: { symbol } });
export const getOracleKeys = (opts = {}) => callResource("oracle-keys", opts);

/** Unpaid probe: returns decoded PAYMENT-REQUIRED (no signing, no payment). Sends the partner tag like a paid call would. */
export async function probe(id = "brief", baseUrl = DEFAULT_BASE_URL, opts = {}) {
  const { url } = await resolveResource(id, { ...opts, baseUrl });
  const headers = {};
  const tag = resolvePartnerTag(opts.env ?? process.env, opts.partnerTag);
  if (tag) headers[PARTNER_HEADER] = tag;
  const res = await (opts.baseFetch ?? fetch)(url, { headers, redirect: "manual", signal: AbortSignal.timeout(opts.timeoutMs ?? RESPONSE_TIMEOUT_MS) });
  const h = res.headers.get("payment-required");
  return { status: res.status, required: h ? JSON.parse(Buffer.from(h, "base64").toString()) : null };
}
