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
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
let missing = 0;
for (const p of PATCHES) {
  const f = join(pkgDir, p.file);
  const src = readFileSync(f, "utf8");
  if (src.includes(p.to)) {
    console.log(`= ${p.name}`);
    continue;
  }
  const n = src.split(p.from).length - 1;
  if (n !== 1) {
    console.error(`alto-patch: ${p.file}: expected the reviewed source exactly once, found ${n}`);
    process.exit(1);
  }
  if (check) {
    console.error(`alto-patch: NOT applied: ${p.name}`);
    missing++;
    continue;
  }
  writeFileSync(f, src.replace(p.from, p.to));
  console.log(`+ ${p.name}`);
}
process.exit(missing ? 1 : 0);
