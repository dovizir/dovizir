#!/usr/bin/env node
// alto-patch.mjs: three source fixes for @pimlico/alto 0.0.21 (the latest
// release), applied in place to an install. Idempotent; refuses any other
// version or any source that does not match byte-for-byte what was reviewed.
//
//   node ops/prod/alto-patch.mjs <ALTO_HOME>        (stack.sh runs it before every start)
//   node ops/prod/alto-patch.mjs --check <ALTO_HOME> (exit 1 if not patched)
//
// 1. DROP ops that fail the bundler's 2nd validation (mempool.js shouldSkip).
//    As shipped, the catch returns no `removeOutstanding`, so process() puts
//    the op back in the mempool, and the outstanding queue pops the LOWEST
//    maxFeePerGas first. Ten cheap ops whose validation was flipped after
//    eth_sendUserOperation (a sarraf removing its own members, an account
//    spending its nonce elsewhere, ...) then fill every popped batch
//    (mempool-pop-batch-size 10) forever and no bundle is ever built again:
//    a total sponsorship outage (ops/prod/reputation-repro.sh starvation with
//    ALTO_V06_TRACER_FIX=1). Only safe mode runs that 2nd validation
//    (shouldSkip returns early otherwise), so production's unsafe mode is not
//    exposed today; the patch keeps it that way if safe mode is turned on.
// 2. Use the v0.6 tracer for v0.6 simulateValidation (SafeValidator.js). As
//    shipped it imports BundlerCollectorTracerV07, whose depth offsets assume
//    the v0.7 PimlicoSimulations wrapper, so safe mode rejects EVERY v0.6 op
//    with a raw-hex error. Production runs unsafe mode (env.sh); this only
//    keeps `ALTO_SAFE_MODE=true` from being an instant outage.
// 3. Listen on 127.0.0.1, not the hard-coded 0.0.0.0 (rpc/server.js): Alto is
//    meant to be reachable only through ops/prod/bundler-guard.mjs.
//
// Integrity: every file it touches is pinned by sha256, both as npm ships it
// (checked against `npm pack @pimlico/alto@0.0.21`) and as patched. A file is
// either left alone (already the patched pin), patched (the pristine pin, and
// the result must hash to the patched pin), or the run refuses before writing
// anything: an edited, half-patched or tampered install never starts. Each
// write is tmp + rename, so a crash leaves every file pristine or patched.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const PINS = {
  "esm/mempool/mempool.js": {
    pristine: "5a4e05d3928b565c81962a2dae16d58754f0aeee1fe097eebf745199bd2a1efc",
    patched: "a2b17d275fe0a317f08d4f3416fa8797934fd30407270680fa335a6e3c57349a",
  },
  "esm/rpc/validation/SafeValidator.js": {
    pristine: "e9f3575ff7041d0448ab17753f75e15ae15a4c0638199edc481bf0170b7c76a4",
    patched: "fe6557c9eb1177b2c5cd7dec542316699f63da85cb9b03b664eaaa5bf843ec35",
  },
  "esm/rpc/server.js": {
    pristine: "ab88a74ffbb24f19fe46a360f0602fa69e64f25df57f732be0a533ac57768fcb",
    patched: "c164f453da659336ce6f9b4c434ff118832897ac27a8a497f2a26f809404bae9",
  },
};

const MARK = "/* dovizir-alto-patch */";
const PATCHES = [
  {
    name: "drop ops that fail the 2nd validation",
    file: "esm/mempool/mempool.js",
    from: `            this.reputationManager.decreaseUserOpSeenStatus(userOp, entryPoint, e instanceof RpcError ? e.message : JSON.stringify(e));
            return {
                skip: true,
                paymasterDeposit,`,
    to: `            this.reputationManager.decreaseUserOpSeenStatus(userOp, entryPoint, e instanceof RpcError ? e.message : JSON.stringify(e));
            return {
                skip: true,
                removeOutstanding: true, ${MARK}
                paymasterDeposit,`,
  },
  {
    name: "v0.6 tracer for v0.6 validation",
    file: "esm/rpc/validation/SafeValidator.js",
    from: `import { bundlerCollectorTracer } from "./BundlerCollectorTracerV07.js";`,
    to: `import { bundlerCollectorTracer } from "./BundlerCollectorTracerV07.js";
import { bundlerCollectorTracer as bundlerCollectorTracerV06 } from "./BundlerCollectorTracerV06.js"; ${MARK}`,
  },
  {
    name: "v0.6 tracer for v0.6 validation (use)",
    file: "esm/rpc/validation/SafeValidator.js",
    from: `                functionName: "simulateValidation",
                args: [userOp]
            })
        }, {
            tracer: bundlerCollectorTracer,`,
    to: `                functionName: "simulateValidation",
                args: [userOp]
            })
        }, {
            tracer: bundlerCollectorTracerV06, ${MARK}`,
  },
  {
    // 0.0.21 hard-codes host 0.0.0.0 (no flag), so the "private" Alto port was
    // reachable from the network and bundler-guard could simply be bypassed
    // (debug_*, strangers' paymasters and accounts). Found by the rc2 dress
    // rehearsal's topology check. Production's Alto listens on loopback only.
    name: "listen on loopback only",
    file: "esm/rpc/server.js",
    from: `        this.fastify.listen({ port: this.config.port, host: "0.0.0.0" });`,
    to: `        this.fastify.listen({ port: this.config.port, host: "127.0.0.1" }); ${MARK}`,
  },
];

/**
 * Plan the patch of an install: → { status: "patched" | "apply" | "refuse", lines, writes }.
 * Nothing is written here; `writes` is [file, content] for every file to patch.
 */
export function plan(pkgDir, { check = false, read = (f) => readFileSync(f, "utf8") } = {}) {
  const lines = [];
  const writes = [];
  let missing = 0;
  for (const [file, pin] of Object.entries(PINS)) {
    const f = join(pkgDir, file);
    const src = read(f);
    const h = sha256(src);
    const names = PATCHES.filter((p) => p.file === file).map((p) => p.name).join(", ");
    if (h === pin.patched) {
      lines.push(`= ${file} (${names})`);
      continue;
    }
    if (h !== pin.pristine) {
      return { status: "refuse", lines: [...lines, `alto-patch: ${file} is neither the reviewed 0.0.21 source nor its patched form (sha256 ${h}); reinstall @pimlico/alto@0.0.21`], writes: [] };
    }
    missing++;
    if (check) {
      lines.push(`alto-patch: NOT applied: ${file} (${names})`);
      continue;
    }
    let out = src;
    for (const p of PATCHES.filter((x) => x.file === file)) {
      const n = out.split(p.from).length - 1;
      if (n !== 1) return { status: "refuse", lines: [...lines, `alto-patch: ${file}: expected the reviewed source exactly once, found ${n}`], writes: [] };
      out = out.replace(p.from, p.to);
    }
    if (sha256(out) !== pin.patched) return { status: "refuse", lines: [...lines, `alto-patch: ${file}: the patched result does not match its pin`], writes: [] };
    writes.push([f, out]);
    lines.push(`+ ${file} (${names})`);
  }
  return { status: missing === 0 ? "patched" : check ? "refuse" : "apply", lines, writes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  const home = check ? args[1] : args[0];
  if (!home) {
    console.error("usage: alto-patch.mjs [--check] <ALTO_HOME>");
    process.exit(2);
  }
  const pkgDir = join(home, "node_modules/@pimlico/alto");
  const version = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).version;
  if (version !== "0.0.21") {
    console.error(`alto-patch: Alto ${version} is not 0.0.21; re-review the patches for this version`);
    process.exit(1);
  }
  const r = plan(pkgDir, { check });
  for (const l of r.lines) (l.startsWith("alto-patch:") ? console.error : console.log)(l);
  if (r.status === "refuse") process.exit(1);
  for (const [f, out] of r.writes) {
    writeFileSync(`${f}.dovizir-tmp`, out);
    renameSync(`${f}.dovizir-tmp`, f);
  }
  process.exit(0);
}
