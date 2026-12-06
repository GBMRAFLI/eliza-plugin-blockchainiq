// Live Blockchain IQ catalogue: endpoint and price discovery. No hardcoded prices.
export const DEFAULT_BASE_URL = "https://www.blockchainiq.co/api/x402/v1";
export const CATALOGUE_TTL_MS = 5 * 60 * 1000;
export const CATALOGUE_TIMEOUT_MS = 8000;
export const CATALOGUE_MAX_BYTES = 1024 * 1024;
const PATH_PREFIX = "/api/x402/v1";

export class CatalogueError extends Error {
  constructor(message) { super(`Blockchain IQ catalogue unavailable: ${message}`); this.name = "CatalogueError"; }
}

const cache = new Map(); // baseUrl -> { at, value }
export const clearCatalogueCache = () => cache.clear();

/** Read a response body as text, refusing more than maxBytes. */
export async function readCapped(res, maxBytes, label = "response") {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`${label} too large (${declared} bytes)`);
  if (!res.body?.getReader) {
    const t = await res.text();
    if (t.length > maxBytes) throw new Error(`${label} too large`);
    return t;
  }
  const reader = res.body.getReader(); const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) { await reader.cancel().catch(() => {}); throw new Error(`${label} too large (over ${maxBytes} bytes)`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** "$0.03" -> 0.03, "free" -> 0, anything else -> null. */
export function parsePriceUsd(price) {
  if (price === "free") return 0;
  const m = /^\$(\d+(?:\.\d+)?)$/.exec(String(price));
  return m ? Number(m[1]) : null;
}

/** Validate the fields this plugin relies on. Entries it cannot use are dropped and counted, never guessed. */
export function parseCatalogue(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.data)) throw new CatalogueError("unexpected response shape");
  if (json.x402Version !== 2) throw new CatalogueError(`unsupported x402Version ${JSON.stringify(json.x402Version)}`);
  if (json.network !== "eip155:8453") throw new CatalogueError(`unsupported network ${JSON.stringify(json.network)} (this plugin pays on eip155:8453)`);
  const resources = new Map(); let invalid = 0;
  for (const r of json.data) {
    const priceUsd = parsePriceUsd(r?.price);
    const okPath = typeof r?.path === "string" && (r.path === PATH_PREFIX || r.path.startsWith(`${PATH_PREFIX}/`));
    if (!r || typeof r.id !== "string" || r.method !== "GET" || !okPath || priceUsd === null) { invalid++; continue; }
    resources.set(r.id, { id: r.id, method: r.method, path: r.path, price: r.price, priceUsd, title: r.title ?? r.id,
      description: r.description ?? "", params: r.params ?? null });
  }
  if (!resources.size) throw new CatalogueError("no usable resources listed");
  return { source: json.source ?? null, network: json.network, asset: json.asset ?? null, paymentRails: json.paymentRails ?? [],
    resources, invalid };
}

/** Fetch (timeout, size cap, short cache). Throws CatalogueError; never returns stale data after a failure. */
export async function getCatalogue({ baseUrl = DEFAULT_BASE_URL, fetchImpl = fetch, timeoutMs = CATALOGUE_TIMEOUT_MS,
  maxBytes = CATALOGUE_MAX_BYTES, ttlMs = CATALOGUE_TTL_MS, now = Date.now } = {}) {
  const hit = cache.get(baseUrl);
  if (hit && now() - hit.at < ttlMs) return hit.value;
  let res;
  try {
    res = await fetchImpl(baseUrl, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { throw new CatalogueError(`${e?.name === "TimeoutError" ? `no answer within ${timeoutMs} ms` : e?.message ?? e}`); }
  if (!res.ok) throw new CatalogueError(`HTTP ${res.status}`);
  let json;
  try { json = JSON.parse(await readCapped(res, maxBytes, "catalogue")); }
  catch (e) { throw new CatalogueError(e?.message ?? String(e)); }
  const value = parseCatalogue(json);
  cache.set(baseUrl, { at: now(), value });
  return value;
}

export function findResource(catalogue, id) {
  const r = catalogue.resources.get(id);
  if (!r) throw new CatalogueError(`resource "${id}" is not listed`);
  return r;
}

/** Fill {placeholders} from pathParams (URL-encoded); throws when one is missing. */
export function resourcePath(resource, pathParams = {}) {
  return resource.path.replace(/\{(\w+)\}/g, (_, k) => {
    const v = pathParams[k];
    if (v === undefined || v === null || v === "") throw new Error(`Blockchain IQ ${resource.id}: missing path parameter "${k}"`);
    return encodeURIComponent(String(v));
  });
}
