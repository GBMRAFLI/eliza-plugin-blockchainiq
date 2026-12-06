import test from "node:test"; import assert from "node:assert";
import { startMock, stubPayFetch, requests } from "./mock.js";
import { getBrief, probe, resolveAccount, resolvePartnerTag, callResource } from "../src/client.js";
import { clearCatalogueCache } from "../src/catalogue.js";
import { defaultBudget } from "../src/client.js";
import { createBlockchainIqPlugin } from "../src/index.js";

test.beforeEach(() => { clearCatalogueCache(); requests.length = 0; defaultBudget.entries = []; });

test("mock: 402 then paid 200 with settlement", async () => {
  const m = await startMock();
  try {
    const p = await probe("brief", m.base); assert.equal(p.status, 402); assert.equal(p.required.accepts[0].amount, "10000");
    const out = await getBrief({ baseUrl: m.base, payFetch: stubPayFetch });
    assert.equal(out.settlement.transaction, "0xmocktx"); assert.ok(out.data.assets);
    assert.equal(out.resource.price, "$0.01"); // price came from the catalogue
  } finally { m.close(); }
});
test("no signer configured -> clear error", async () => { await assert.rejects(resolveAccount({}), /No signer/); });
test("live: unpaid brief returns 402 on Base (no payment, partner tag sent)", { skip: process.env.SKIP_LIVE === "1" }, async () => {
  const p = await probe("brief");
  assert.equal(p.status, 402); assert.equal(p.required.accepts[0].network, "eip155:8453");
  assert.ok(Number(p.required.accepts[0].amount) > 0);
});
test("plugin action via mock", async () => {
  const m = await startMock();
  try {
    const rt = { getSetting: (k) => ({ BIQ_PRIVATE_KEY: "set" })[k] };
    const a = createBlockchainIqPlugin({ baseUrl: m.base, payFetch: stubPayFetch }).actions[0]; assert.ok(await a.validate(rt));
    let said; const r = await a.handler(rt, {}, {}, {}, (x) => { said = x; });
    assert.ok(r.success); assert.match(said.text, /BTC: 1.*0xmocktx/);
  } finally { m.close(); }
});

test("partner tag: default gbmrafli is sent on the unpaid request and on the paid retry", async () => {
  const m = await startMock();
  try {
    await getBrief({ baseUrl: m.base, payFetch: stubPayFetch, env: {} });
    const hits = requests.filter((r) => r.path === "/api/x402/v1/brief");
    assert.equal(hits.length, 2);
    for (const h of hits) assert.equal(h.headers["x-biq-partner"], "gbmrafli");
    assert.ok(hits[1].headers["payment-signature"]);
  } finally { m.close(); }
});
test("partner tag: configurable via settings, can be disabled, rejects junk", async () => {
  assert.equal(resolvePartnerTag({}), "gbmrafli");
  assert.equal(resolvePartnerTag({ BIQ_PARTNER_TAG: "other-tag" }), "other-tag");
  assert.equal(resolvePartnerTag({ BIQ_PARTNER_TAG: "off" }), null);
  assert.throws(() => resolvePartnerTag({ BIQ_PARTNER_TAG: "a b\r\nx: y" }), /Invalid BIQ_PARTNER_TAG/);
  const m = await startMock();
  try {
    await getBrief({ baseUrl: m.base, payFetch: stubPayFetch, env: { BIQ_PARTNER_TAG: "other-tag" } });
    assert.equal(requests.find((r) => r.path.endsWith("/brief")).headers["x-biq-partner"], "other-tag");
    requests.length = 0;
    await getBrief({ baseUrl: m.base, payFetch: stubPayFetch, env: { BIQ_PARTNER_TAG: "off" } });
    assert.equal(requests.find((r) => r.path.endsWith("/brief")).headers["x-biq-partner"], undefined);
  } finally { m.close(); }
});
test("partner tag is read from plugin settings (runtime.getSetting)", async () => {
  const m = await startMock();
  try {
    const rt = { getSetting: (k) => ({ BIQ_PRIVATE_KEY: "set", BIQ_PARTNER_TAG: "from-settings" })[k] };
    await createBlockchainIqPlugin({ baseUrl: m.base, payFetch: stubPayFetch }).actions[0].handler(rt, {}, {}, {}, () => {});
    assert.equal(requests.find((r) => r.path.endsWith("/brief")).headers["x-biq-partner"], "from-settings");
  } finally { m.close(); }
});
test("free resources are plain GETs without the partner header", async () => {
  const m = await startMock();
  try {
    const out = await callResource("oracle-keys", { baseUrl: m.base, env: {} });
    assert.ok(out.data.ecdsa.signer);
    assert.equal(requests.find((r) => r.path.endsWith("/oracle/keys")).headers["x-biq-partner"], undefined);
  } finally { m.close(); }
});
test("price above BIQ_MAX_USD is refused before any paid request", async () => {
  const m = await startMock();
  try {
    await assert.rejects(getBrief({ baseUrl: m.base, payFetch: stubPayFetch, env: { BIQ_MAX_USD: "0.005" } }), /above BIQ_MAX_USD/);
    assert.equal(requests.filter((r) => r.path.endsWith("/brief")).length, 0);
  } finally { m.close(); }
});
