// Minimal Blockchain IQ x402 client. Signer is pluggable; no keys in code.
import { wrapFetchWithPayment, x402Client, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { DEFAULT_BASE_URL, getCatalogue, findResource, resourcePath, readCapped } from "./catalogue.js";

export { DEFAULT_BASE_URL };
export const PARTNER_HEADER = "X-BIQ-Partner";
export const DEFAULT_PARTNER_TAG = "gbmrafli";
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 30000;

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

export function createPayFetch(account, { maxUsd = 0.06, baseFetch = fetch } = {}) {
  const client = x402Client.fromConfig({
    schemes: [{ network: "eip155:8453", client: new ExactEvmScheme(account) }],
    spendControls: { maxAmountPerPayment: maxUsd },
  });
  return wrapFetchWithPayment(baseFetch, client);
}

const catalogueOpts = (opts, base) => ({ baseUrl: base, fetchImpl: opts.catalogueFetch ?? opts.fetchImpl ?? fetch, ...opts.catalogue });

/** Resolve a catalogue entry into a concrete URL on the configured API origin (host comes from baseUrl, path from the catalogue). */
export async function resolveResource(id, opts = {}) {
  const env = opts.env ?? process.env;
  const base = opts.baseUrl ?? env.BIQ_BASE_URL ?? DEFAULT_BASE_URL;
  const catalogue = await getCatalogue(catalogueOpts(opts, base));
  const resource = findResource(catalogue, id);
  const qs = opts.query ? "?" + new URLSearchParams(opts.query) : "";
  return { base, resource, url: `${new URL(base).origin}${resourcePath(resource, opts.pathParams)}${qs}` };
}

/** Call a catalogue resource by id. Paid resources go through x402 and carry the partner tag; free ones are a plain GET. */
export async function callResource(id = "brief", opts = {}) {
  const env = opts.env ?? process.env;
  const { resource, url } = await resolveResource(id, opts);
  const paid = resource.priceUsd > 0;
  const maxUsd = Number(env.BIQ_MAX_USD ?? 0.06);
  if (paid && !(resource.priceUsd <= maxUsd)) {
    throw new Error(`Blockchain IQ ${id} costs ${resource.price}, above BIQ_MAX_USD ${maxUsd}; nothing was paid`);
  }
  const headers = { accept: "application/json" };
  const tag = paid ? resolvePartnerTag(env, opts.partnerTag) : null;
  if (tag) headers[PARTNER_HEADER] = tag;
  let doFetch = opts.baseFetch ?? fetch;
  if (paid) doFetch = opts.payFetch ?? createPayFetch(await resolveAccount(env, opts.account), { maxUsd, baseFetch: opts.baseFetch });
  const res = await doFetch(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? RESPONSE_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Blockchain IQ ${id}: HTTP ${res.status}`);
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
  const res = await (opts.baseFetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(opts.timeoutMs ?? RESPONSE_TIMEOUT_MS) });
  const h = res.headers.get("payment-required");
  return { status: res.status, required: h ? JSON.parse(Buffer.from(h, "base64").toString()) : null };
}
