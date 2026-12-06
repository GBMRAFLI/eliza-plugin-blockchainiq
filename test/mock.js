import http from "node:http";
import { readFileSync } from "node:fs";
import { verifyTypedData, keccak256, toBytes } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { REPORT_TYPES } from "../src/oracle.js";

const fixture = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), "utf8"));
export const catalogueFixture = () => fixture("catalogue.json");
export const keysFixture = () => fixture("oracle-keys.json");
export const oracleAccount = privateKeyToAccount(generatePrivateKey()); // throwaway, per test run
export const PAY_TO = catalogueFixture().paymentRails.find((r) => r.network === "eip155:8453").payTo; // what the catalogue says to pay
export const seen = [];
export const requests = []; // { path, headers } for every request the mock receives

export async function signReport(account, verifier, over = {}) {
  const now = Math.floor(Date.now() / 1000);
  const report = { feedId: "0x" + "11".repeat(32), value: "6197090839500", decimals: 8, observedAt: String(now - 60), expiresAt: String(now + 3600),
    metaHash: "0x" + "22".repeat(32), ...over };
  const signature = await account.signTypedData({
    domain: { name: "BIQ Oracle", version: "1", chainId: 8453, verifyingContract: verifier }, types: REPORT_TYPES, primaryType: "Report",
    message: { ...report, value: BigInt(report.value), observedAt: BigInt(report.observedAt), expiresAt: BigInt(report.expiresAt) } });
  return { report, signature };
}

// Local mock x402 server: serves the catalogue fixture, 402 without payment header, 200 + PAYMENT-RESPONSE with one.
export function startMock(port = 0, { catalogue = catalogueFixture(), catalogueStatus = 200 } = {}) {
  const keys = keysFixture(); keys.data.ecdsa.signer = oracleAccount.address; // mock signs with a throwaway key
  const verifier = keys.data.verifier;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const price = (id) => Math.round(Number(catalogue.data.find((r) => r.id === id).price.slice(1)) * 1e6);
  const settle = { success: true, transaction: "0xmocktx", network: "eip155:8453", payer: "0xmockpayer" };
  const srv = http.createServer(async (q, r) => {
    const u = new URL(q.url, "http://x"); const p = u.pathname.replace(/\/$/, "");
    requests.push({ path: p, headers: q.headers });
    const json = (o, s = 200, h = {}) => { r.writeHead(s, { "content-type": "application/json", ...h }); r.end(JSON.stringify(o)); };
    if (p === "/api/x402/v1") return json(catalogue, catalogueStatus);
    if (p === "/api/x402/v1/oracle/keys") return json(keys);
    let id = null;
    if (p === "/api/x402/v1/brief") id = "brief";
    else if (p === "/api/x402/v1/event-risk") id = "event-risk";
    else if (/^\/api\/x402\/v1\/oracle\/price\/[^/]+$/.test(p)) id = "oracle-price";
    if (!id) { r.writeHead(404); return r.end(); }
    const req402 = { x402Version: 2, error: "Payment required", resource: { url: `mock${p}` },
      accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(price(id)), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
    const raw = q.headers["payment-signature"] || q.headers["x-payment"];
    if (!raw) return json({}, 402, { "payment-required": b64(req402) });
    let verified = false, payer = "0xmockpayer";
    if (raw !== "stub") {
      try {
        const pp = JSON.parse(Buffer.from(raw, "base64").toString());
        const a = pp.payload.authorization; payer = a.from;
        verified = await verifyTypedData({ address: a.from, signature: pp.payload.signature,
          domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: req402.accepts[0].asset },
          types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
          primaryType: "TransferWithAuthorization",
          message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) } });
        seen.push({ payer, verified, value: a.value, to: a.to });
      } catch (e) { seen.push({ error: String(e) }); }
      if (!verified) return json({ error: "bad signature" }, 402);
    }
    const hdr = { "payment-response": b64({ ...settle, payer, verified }) };
    if (id === "oracle-price") {
      const symbol = decodeURIComponent(p.split("/").pop());
      const feed = `BIQ_PRICE_BASE:${symbol}/USD`;
      const { report, signature } = await signReport(oracleAccount, verifier, { feedId: keccak256(toBytes(feed)) });
      return json({ data: { feed, symbol, priceUsd: "61970.908395", network: "base", chainId: 8453, verifier,
        signer: oracleAccount.address, report, signature } }, 200, hdr);
    }
    json({ data: { assets: [{ symbol: "BTC", price: 1 }], events: [], riskFlags: [] } }, 200, hdr);
  });
  return new Promise((ok) => srv.listen(port, () => {
    const url = `http://127.0.0.1:${srv.address().port}`;
    ok({ url, base: `${url}/api/x402/v1`, verifier, close: () => { srv.closeAllConnections(); srv.close(); } });
  }));
}
// Stub "paid" fetch: retries with a fake header. No real signing.
export const stubPayFetch = async (url, init = {}) => {
  const r = await fetch(url, init);
  if (r.status !== 402) return r;
  return fetch(url, { ...init, headers: { ...(init.headers || {}), "PAYMENT-SIGNATURE": "stub" } });
};
