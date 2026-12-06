import test from "node:test"; import assert from "node:assert";
import { readFileSync } from "node:fs";
import { parseCatalogue, getCatalogue, findResource, resourcePath, parsePriceUsd, clearCatalogueCache, CatalogueError } from "../src/catalogue.js";
import { startMock, catalogueFixture } from "./mock.js";
import { getBrief } from "../src/client.js";

const fx = () => JSON.parse(readFileSync(new URL("./fixtures/catalogue.json", import.meta.url), "utf8"));
test.beforeEach(() => clearCatalogueCache());

test("parseCatalogue reads the live-shaped fixture: ids, paths, prices", () => {
  const c = parseCatalogue(fx());
  assert.equal(findResource(c, "oracle-price").path, "/api/x402/v1/oracle/price/{symbol}");
  assert.equal(findResource(c, "oracle-price").priceUsd, 0.03);
  assert.equal(findResource(c, "brief").priceUsd, 0.01);
  assert.equal(findResource(c, "oracle-keys").priceUsd, 0);
  assert.equal(c.invalid, 0);
});
test("parsePriceUsd", () => { assert.equal(parsePriceUsd("$0.03"), 0.03); assert.equal(parsePriceUsd("free"), 0); assert.equal(parsePriceUsd("3 USDC"), null); });
test("entries that cannot be used are dropped and counted, never guessed", () => {
  const j = fx(); j.data.push({ id: "x", method: "POST", path: "/api/x402/v1/x", price: "$1" }, { id: "y", method: "GET", path: "https://evil.example/x", price: "$1" }, { id: "z", method: "GET", path: "/api/x402/v1/z", price: "lots" });
  const c = parseCatalogue(j); assert.equal(c.invalid, 3); assert.throws(() => findResource(c, "x"), /not listed/);
});
test("wrong shape, version or network fails clearly", () => {
  assert.throws(() => parseCatalogue({}), CatalogueError);
  assert.throws(() => parseCatalogue({ ...fx(), x402Version: 1 }), /x402Version/);
  assert.throws(() => parseCatalogue({ ...fx(), network: "solana:x" }), /network/);
  assert.throws(() => parseCatalogue({ ...fx(), data: [] }), /no usable resources/);
});
test("resourcePath fills and encodes placeholders, rejects missing", () => {
  const r = findResource(parseCatalogue(fx()), "oracle-price");
  assert.equal(resourcePath(r, { symbol: "cbBTC" }), "/api/x402/v1/oracle/price/cbBTC");
  assert.equal(resourcePath(r, { symbol: "a/b?c" }), "/api/x402/v1/oracle/price/a%2Fb%3Fc");
  assert.throws(() => resourcePath(r, {}), /missing path parameter/);
});
test("getCatalogue caches briefly (mock fetch counts calls)", async () => {
  let n = 0; let t = 1000;
  const fetchImpl = async () => { n++; return new Response(JSON.stringify(fx()), { status: 200 }); };
  const o = { baseUrl: "http://x/api/x402/v1", fetchImpl, ttlMs: 5000, now: () => t };
  await getCatalogue(o); await getCatalogue(o); assert.equal(n, 1);
  t += 6000; await getCatalogue(o); assert.equal(n, 2);
});
test("unavailable catalogue fails clearly and never falls back to stale prices", async () => {
  let ok = true; let t = 0;
  const fetchImpl = async () => (ok ? new Response(JSON.stringify(fx())) : new Response("nope", { status: 503 }));
  const o = { baseUrl: "http://x/api/x402/v1", fetchImpl, ttlMs: 1000, now: () => t };
  await getCatalogue(o); ok = false; t = 5000;
  await assert.rejects(getCatalogue(o), /catalogue unavailable: HTTP 503/);
  await assert.rejects(getCatalogue({ ...o, fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }), /unavailable: ECONNREFUSED/);
  await assert.rejects(getCatalogue({ ...o, fetchImpl: async () => new Response("not json") }), CatalogueError);
});
test("timeout: a hanging catalogue is abandoned", async () => {
  const fetchImpl = (u, { signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(signal.reason)));
  await assert.rejects(getCatalogue({ baseUrl: "http://x/api/x402/v1", fetchImpl, timeoutMs: 30 }), /no answer within 30 ms/);
});
test("size cap: an oversized catalogue is refused", async () => {
  const big = new Response("x".repeat(5000));
  await assert.rejects(getCatalogue({ baseUrl: "http://x/api/x402/v1", fetchImpl: async () => big, maxBytes: 1000 }), /too large/);
});
test("paid call fails clearly when the catalogue is down; nothing is requested from the paid endpoint", async () => {
  const m = await startMock(0, { catalogueStatus: 503 });
  try { await assert.rejects(getBrief({ baseUrl: m.base, env: {} }), /catalogue unavailable/); } finally { m.close(); }
});
test("fixture matches what the mock serves", () => { assert.equal(catalogueFixture().data.length, fx().data.length); });
