import test from "node:test"; import assert from "node:assert";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startMock, stubPayFetch, requests, signReport, oracleAccount, keysFixture } from "./mock.js";
import { verifyOracleReport, parseKeys, pickSymbol } from "../src/oracle.js";
import { clearCatalogueCache } from "../src/catalogue.js";
import plugin from "../src/index.js";

const [signedPrice, verifyReport] = ["BLOCKCHAINIQ_SIGNED_PRICE", "BLOCKCHAINIQ_VERIFY_REPORT"].map((n) => plugin.actions.find((a) => a.name === n));
const verifier = keysFixture().data.verifier;
const keys = () => ({ signer: oracleAccount.address, verifier, chainId: 8453 });
test.beforeEach(() => { clearCatalogueCache(); requests.length = 0; });

test("actions follow the plugin pattern: name, similes, validate, handler, examples", () => {
  for (const a of [signedPrice, verifyReport]) {
    assert.ok(a && a.similes.length && typeof a.validate === "function" && typeof a.handler === "function" && a.examples[0].length === 2);
    assert.ok(a.examples[0][1].content.actions.includes(a.name));
  }
});
test("validate: signed price needs a signer, verify does not", async () => {
  assert.equal(await signedPrice.validate({ getSetting: () => undefined }), process.env.BIQ_PRIVATE_KEY || process.env.BIQ_SIGNER_MODULE ? true : false);
  assert.equal(await signedPrice.validate({ getSetting: (k) => (k === "BIQ_PRIVATE_KEY" ? "x" : undefined) }), true);
  assert.equal(await verifyReport.validate({ getSetting: () => undefined }), true);
});
test("pickSymbol: from options or message text; rejects junk", () => {
  assert.equal(pickSymbol({ symbol: "cbbtc" }), "cbBTC");
  assert.equal(pickSymbol({}, { content: { text: "price of weth please" } }), "WETH");
  assert.equal(pickSymbol({}, { content: { text: "hello" } }), null);
  assert.throws(() => pickSymbol({ symbol: "../x" }), /Invalid symbol/);
});

test("verifyOracleReport: valid report passes, every gating check true", async () => {
  const d = await signReport(oracleAccount, verifier);
  const v = await verifyOracleReport(d, keys());
  assert.equal(v.valid, true); assert.equal(v.signer, oracleAccount.address); assert.equal(v.value, "61970.908395");
  assert.equal(v.checks.onChain, null);
});
test("verifyOracleReport: tampered value, wrong signer, expired, bad window, bad price, bad digest all fail", async () => {
  const d = await signReport(oracleAccount, verifier);
  const t = { ...d, report: { ...d.report, value: "1" } };
  assert.equal((await verifyOracleReport(t, keys())).checks.signerIsPublished, false);
  const other = privateKeyToAccount(generatePrivateKey());
  assert.equal((await verifyOracleReport(await signReport(other, verifier), keys())).valid, false);
  const old = await signReport(oracleAccount, verifier, { observedAt: "1000", expiresAt: "2000" });
  assert.equal((await verifyOracleReport(old, keys())).checks.notExpired, false);
  const now = Math.floor(Date.now() / 1000);
  const wide = await signReport(oracleAccount, verifier, { observedAt: String(now - 10), expiresAt: String(now + 49 * 3600) });
  assert.equal((await verifyOracleReport(wide, keys())).checks.windowOk, false);
  assert.equal((await verifyOracleReport({ ...d, priceUsd: "1.5" }, keys())).checks.valueMatchesPrice, false);
  assert.equal((await verifyOracleReport({ ...d, priceUsd: "61970.908395" }, keys())).checks.valueMatchesPrice, true);
  assert.equal((await verifyOracleReport({ ...d, digest: "0x" + "00".repeat(32) }, keys())).checks.digestMatches, false);
  assert.equal((await verifyOracleReport(d, keys(), { expectedSigner: other.address })).valid, false);
  await assert.rejects(verifyOracleReport({ ...d, signature: "0x12" }, keys()), /malformed signature/);
  await assert.rejects(verifyOracleReport({ ...d, report: { ...d.report, feedId: "nope" } }, keys()), /malformed report/);
});
test("verifyOracleReport: on-chain isValid is used when a reader is given and is gating", async () => {
  const d = await signReport(oracleAccount, verifier);
  let call; const yes = async (a) => { call = a; return true; };
  const v = await verifyOracleReport(d, keys(), { readContract: yes });
  assert.equal(v.checks.onChain, true); assert.equal(call.functionName, "isValid"); assert.equal(call.address, verifier);
  assert.equal((await verifyOracleReport(d, keys(), { readContract: async () => false })).valid, false);
  const boom = await verifyOracleReport(d, keys(), { readContract: async () => { throw new Error("rpc down"); } });
  assert.equal(boom.valid, false); assert.match(boom.reasons.join(" "), /rpc down/);
});
test("parseKeys rejects a malformed keys response", () => {
  assert.equal(parseKeys(keysFixture().data).chainId, 8453);
  assert.throws(() => parseKeys({}), /unexpected oracle keys/);
});

test("BLOCKCHAINIQ_SIGNED_PRICE via mock: paid call carries partner tag, report verifies, price from catalogue", async () => {
  const m = await startMock();
  try {
    const rt = { getSetting: (k) => ({ BIQ_PRIVATE_KEY: "set" })[k] };
    let said;
    const r = await signedPrice.handler(rt, { content: { text: "signed cbBTC price" } }, {}, { baseUrl: m.base, payFetch: stubPayFetch }, (x) => { said = x; });
    assert.equal(r.success, true); assert.match(said.text, /cbBTC: \$61970.908395 - VERIFIED/); assert.equal(r.data.resource.price, "$0.03");
    const hits = requests.filter((q) => q.path === "/api/x402/v1/oracle/price/cbBTC");
    assert.equal(hits.length, 2); for (const h of hits) assert.equal(h.headers["x-biq-partner"], "gbmrafli");
    const keysReq = requests.find((q) => q.path.endsWith("/oracle/keys")); assert.equal(keysReq.headers["x-biq-partner"], undefined);
  } finally { m.close(); }
});
test("BLOCKCHAINIQ_SIGNED_PRICE: no symbol -> clear error, nothing requested", async () => {
  const m = await startMock();
  try {
    const rt = { getSetting: (k) => ({ BIQ_PRIVATE_KEY: "set" })[k] };
    await assert.rejects(signedPrice.handler(rt, { content: { text: "price?" } }, {}, { baseUrl: m.base, payFetch: stubPayFetch }), /needs a symbol/);
    assert.equal(requests.length, 0);
  } finally { m.close(); }
});
test("BLOCKCHAINIQ_SIGNED_PRICE: unavailable keys fail before anything is paid", async () => {
  const m = await startMock();
  try {
    const rt = { getSetting: (k) => ({ BIQ_PRIVATE_KEY: "set" })[k] };
    const catalogue = JSON.parse(JSON.stringify((await (await fetch(m.base)).json())));
    catalogue.data = catalogue.data.filter((r) => r.id !== "oracle-keys");
    const m2 = await startMock(0, { catalogue }); requests.length = 0;
    try { await assert.rejects(signedPrice.handler(rt, {}, {}, { symbol: "WETH", baseUrl: m2.base, payFetch: stubPayFetch }), /not listed/); } finally { m2.close(); }
    assert.equal(requests.filter((q) => q.path.includes("/oracle/price/")).length, 0);
  } finally { m.close(); }
});
test("BLOCKCHAINIQ_VERIFY_REPORT: verifies a held report for free; no paid request, no partner tag", async () => {
  const m = await startMock();
  try {
    const d = await signReport(oracleAccount, verifier);
    const r = await verifyReport.handler({ getSetting: () => undefined }, {}, {}, { data: d, baseUrl: m.base });
    assert.equal(r.success, true); assert.match(r.text, /VERIFIED/);
    assert.ok(requests.every((q) => !q.path.includes("/oracle/price")) && requests.every((q) => !q.headers["x-biq-partner"]));
    const bad = await verifyReport.handler({ getSetting: () => undefined }, {}, {}, { data: { ...d, report: { ...d.report, value: "5" } }, baseUrl: m.base });
    assert.equal(bad.success, false); assert.match(bad.text, /NOT VERIFIED/);
    await assert.rejects(verifyReport.handler({ getSetting: () => undefined }, {}, {}, { baseUrl: m.base }), /needs \{ report, signature \}/);
  } finally { m.close(); }
});
test("live (read-only, free): real oracle keys parse; local EIP-712 digest equals the Base BIQVerifier hashReport", { skip: process.env.SKIP_LIVE === "1" }, async () => {
  const { callResource } = await import("../src/client.js");
  const { createReadContract, REPORT_TYPES } = await import("../src/oracle.js");
  const { hashTypedData } = await import("viem");
  const k = parseKeys((await callResource("oracle-keys", { env: {} })).data);
  assert.equal(k.chainId, 8453); assert.match(k.signer, /^0x[0-9a-fA-F]{40}$/);
  const read = await createReadContract("https://mainnet.base.org");
  const report = { feedId: "0x" + "11".repeat(32), value: 123456789n, decimals: 8, observedAt: 1795135808n, expiresAt: 1795265408n, metaHash: "0x" + "22".repeat(32) };
  const abi = [{ type: "function", name: "hashReport", stateMutability: "view", inputs: [{ name: "r", type: "tuple", components: REPORT_TYPES.Report }], outputs: [{ type: "bytes32" }] }];
  const onchain = await read({ address: k.verifier, abi, functionName: "hashReport", args: [report] });
  const local = hashTypedData({ domain: { name: "BIQ Oracle", version: "1", chainId: 8453, verifyingContract: k.verifier }, types: REPORT_TYPES, primaryType: "Report", message: report });
  assert.equal(onchain, local);
});
