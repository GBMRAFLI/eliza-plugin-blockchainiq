// One paid call to a catalogue resource (default "brief"; or "oracle-price" with a symbol). Requires BIQ_PRIVATE_KEY or BIQ_SIGNER_MODULE.
// The price is read from the live catalogue and printed before anything is signed.
import { callResource, resolveResource } from "../src/client.js";
const [id = "brief", symbol] = process.argv.slice(2);
const opts = symbol ? { pathParams: { symbol } } : {};
const { resource } = await resolveResource(id, opts);
if (process.env.BIQ_CONFIRM_PAID !== "yes") { console.error(`Refusing: ${id} costs ${resource.price}. Set BIQ_CONFIRM_PAID=yes to spend it`); process.exit(2); }
const { data, settlement } = await callResource(id, opts);
console.log(JSON.stringify(data, null, 2));
console.log("SETTLEMENT", JSON.stringify(settlement));
