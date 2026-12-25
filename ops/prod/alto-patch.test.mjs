// Run: node --test ops/prod/alto-patch.test.mjs
//   ALTO_HOME=<an install of @pimlico/alto@0.0.21> also runs the real-file tests
//   (on a COPY in a temp dir; the install itself is never written).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PINS, plan } from "./alto-patch.mjs";

const SCRIPT = fileURLToPath(new URL("./alto-patch.mjs", import.meta.url));
const run = (...a) => { try { execFileSync("node", [SCRIPT, ...a], { stdio: "pipe" }); return 0; } catch (e) { return e.status; } };

test("unknown source is refused before anything is written", () => {
  const r = plan("/nowhere", { read: () => "// not alto\n" });
  assert.equal(r.status, "refuse");
  assert.deepEqual(r.writes, []);
  assert.match(r.lines.at(-1), /neither the reviewed 0.0.21 source nor its patched form/);
  assert.equal(plan("/nowhere", { check: true, read: () => "x" }).status, "refuse");
});

const home = process.env.ALTO_HOME;
const pkg = home && join(home, "node_modules/@pimlico/alto");
test("real install: apply, idempotent, --check, tamper refused (on a copy)", { skip: !(pkg && existsSync(pkg)) && "set ALTO_HOME" }, () => {
  const t = mkdtempSync(join(tmpdir(), "alto-patch-"));
  try {
    const p = join(t, "node_modules/@pimlico/alto");
    cpSync(join(pkg, "package.json"), join(p, "package.json"));
    for (const f of Object.keys(PINS)) cpSync(join(pkg, f), join(p, f));
    const before = plan(p).status;
    assert.ok(["apply", "patched"].includes(before));
    assert.equal(run(t), 0);
    assert.equal(run("--check", t), 0);
    assert.equal(run(t), 0, "idempotent");
    assert.equal(plan(p).status, "patched");
    const server = join(p, "esm/rpc/server.js");
    assert.match(readFileSync(server, "utf8"), /host: "127\.0\.0\.1"/);
    appendFileSync(server, "\n// tampered\n");
    assert.equal(run(t), 1, "a tampered file is refused");
    assert.equal(run("--check", t), 1);
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});
