// Run: node src/lib/notes/tranche.test.mjs
// @dovizir/notes accepts only whole-byte hex. `0x${id.toString(16)}` yields
// "0x0" for tranche 0 and an odd nibble count for any id with a leading zero
// nibble — the bug that stopped the guided notes demo at step 1.
import assert from "node:assert/strict";
import { trancheHex } from "./tranche.mjs";

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const evenBytes = (h) => /^0x[0-9a-f]*$/.test(h) && h.length % 2 === 0;

ok(trancheHex(0n) === "0x" + "00".repeat(32), "tranche 0 → 32 zero bytes, not 0x0");
ok(evenBytes(trancheHex(0x0abcn)), "leading-zero nibble still whole bytes");
ok(trancheHex(0x70997970c51812dc3a010c7d01b50e0d17dc79c8n).endsWith("70997970c51812dc3a010c7d01b50e0d17dc79c8"), "sarraf tranche keeps its value");
ok(trancheHex(0x70997970c51812dc3a010c7d01b50e0d17dc79c8n).length === 66, "always 32 bytes");
ok(BigInt(trancheHex(123456789n)) === 123456789n, "round-trips");
assert.throws(() => trancheHex(-1n), /tranche/);
assert.throws(() => trancheHex(1n << 256n), /tranche/);
n += 2;
console.log(`tranche: ${n} assertions passed`);
