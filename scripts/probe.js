// Unpaid probe: prints the 402 challenge for a catalogue resource (default "brief"; e.g. "oracle-price cbBTC"). No signing, no payment.
import { probe, DEFAULT_BASE_URL } from "../src/client.js";
const [id = "brief", symbol] = process.argv.slice(2);
const r = await probe(id, process.env.BIQ_BASE_URL ?? DEFAULT_BASE_URL, symbol ? { pathParams: { symbol } } : {});
console.log(JSON.stringify({ status: r.status, amount: r.required?.accepts?.[0]?.amount, network: r.required?.accepts?.[0]?.network, payTo: r.required?.accepts?.[0]?.payTo }, null, 2));
