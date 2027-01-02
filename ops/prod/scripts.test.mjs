// Run: node --test ops/prod/scripts.test.mjs
// Safety properties of the production shell scripts that a reviewer found
// missing (verify/v1-rc1-offchain): backup file modes, no secret in argv, and
// the rehearsals never deleting a real deploy's gitignored receipts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const mode = (p) => statSync(p).mode & 0o777;

test("backup.sh writes owner-only copies even under cron's umask 022", () => {
  const require = createRequire(join(REPO, "services/indexer/package.json"));
  const Database = require("better-sqlite3");
  const home = mkdtempSync(join(tmpdir(), "backup-"));
  mkdirSync(join(home, "state"));
  const dbPath = join(home, "state", "indexer.db");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE t (x TEXT); INSERT INTO t VALUES ('IR12 0570 bank details')");
  db.close();
  writeFileSync(join(home, "sarraf-profiles.json"), "{}");
  const out = join(home, "backups");
  execFileSync("bash", ["-c", 'umask 022; exec "$0" "$@"', join(HERE, "backup.sh"), dbPath, out, "14", join(home, "sarraf-profiles.json")], { stdio: "pipe" });
  assert.equal(mode(out), 0o700, "backup dir");
  const files = readdirSync(out);
  assert.ok(files.some((f) => f.endsWith(".db.gz")) && files.some((f) => f.startsWith("files-")), files.join(","));
  for (const f of files) assert.equal(mode(join(out, f)), 0o600, f);
});

for (const [before, after] of [[5, 10], [2000, 500]]) {
  test(`README section 4 restores over a database that was in use (${before} rows in the backup, ${after} after it)`, () => {
    const require = createRequire(join(REPO, "services/indexer/package.json"));
    const Database = require("better-sqlite3");
    const home = mkdtempSync(join(tmpdir(), "restore-"));
    const prod = join(home, "dovizir-prod");
    mkdirSync(join(prod, "state"), { recursive: true });
    writeFileSync(join(prod, "sarraf-profiles.json"), "{}");
    const dbPath = join(prod, "state", "indexer-42220.db");
    // Ends like the indexer under stack.sh stop: SIGTERM, database not closed.
    const write = (rows) => spawnSync("node", ["-e", `
      const db = new (require(process.argv[1]))(process.argv[2]);
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE IF NOT EXISTS join_requests (x); CREATE TABLE IF NOT EXISTS t (x TEXT PRIMARY KEY)");
      const add = db.prepare("INSERT INTO t VALUES (hex(randomblob(150)))");
      for (let i = 0; i < ${rows}; i++) add.run();
      process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);`, require.resolve("better-sqlite3"), dbPath], { timeout: 60_000 });
    assert.equal(write(before).signal, "SIGTERM");
    execFileSync(join(HERE, "backup.sh"), [dbPath, join(prod, "backups"), "14", join(prod, "sarraf-profiles.json")], { stdio: "pipe" });
    assert.equal(write(after).signal, "SIGTERM");
    assert.ok(statSync(`${dbPath}-wal`).size > 0, "the stopped writer leaves its WAL");

    const ts = readdirSync(join(prod, "backups")).find((f) => f.endsWith(".db.gz")).slice("indexer-".length, -".db.gz".length);
    const steps = readFileSync(join(HERE, "README.md"), "utf8").match(/^Restore \(.*\n```bash\n([^]*?)```/m)[1];
    execFileSync("bash", ["-euc", steps.replaceAll("<ts>", ts).replaceAll("ops/prod/stack.sh", ": stack.sh")], { env: { ...process.env, HOME: home }, stdio: "pipe" });
    const db = new Database(dbPath);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    assert.equal(db.prepare("SELECT count(*) FROM t").pluck().get(), before, "exactly the rows of the backup");
    db.close();
  });
}

test("deploy-mainnet.sh never puts the explorer API key in argv (ps-visible)", () => {
  const src = readFileSync(join(HERE, "deploy-mainnet.sh"), "utf8");
  assert.doesNotMatch(src, /--etherscan-api-key\s+"?\$/);
});

for (const script of ["dress-rehearsal.sh", "rehearse-fork.sh"]) {
  test(`${script} refuses to run (and so to clean up) over a real 42220 broadcast dir`, () => {
    // A scratch copy of the repo layout: the script resolves REPO from its own path.
    const root = mkdtempSync(join(tmpdir(), "rehearse-"));
    mkdirSync(join(root, "ops/prod"), { recursive: true });
    mkdirSync(join(root, "packages/contracts/broadcast/DeployV1.s.sol/42220"), { recursive: true });
    const receipts = join(root, "packages/contracts/broadcast/DeployV1.s.sol/42220/run-latest.json");
    writeFileSync(receipts, '{"receipts":[{"blockNumber":"0x1"}]}');
    const copy = join(root, "ops/prod", script);
    writeFileSync(copy, readFileSync(join(HERE, script)), { mode: 0o755 });
    // Free, non-qa ports so the port checks pass and the guard is what stops it.
    const env = { ...process.env, APORT: "18756", ROOT_PORT: "13120", RESTORE_PORT: "14111", RPC_PROXY_PORT: "18565",
      INDEXER_PORT: "14110", WEB_PORT: "13110", BUNDLER_PORT: "14447", REHEARSAL_DIR: join(root, "t"), FORK_URL: "http://127.0.0.1:9" };
    const r = spawnSync("bash", [copy, "--quick"], { env, encoding: "utf8", timeout: 20_000 });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /refusing: .*broadcast/);
    assert.ok(statSync(receipts).isFile(), "the receipts must survive");
  });
}

test("stack.sh keeps the paid RPC key out of bundler.log (Alto logs viem errors with the full URL)", () => {
  const sh = readFileSync(join(HERE, "stack.sh"), "utf8");
  const fn = sh.split("\n").find((l) => l.startsWith("redact_urls()"));
  assert.match(sh, /redact_urls >>"\$PROD_LOGS\/bundler\.log"/);
  const log = [
    '        "URL: https://celo.example-rpc.com/v2/SECRETKEY123",',
    'URL: https://user:SECRETKEY123@rpc.example.com',
    'wss://rpc.example.com?apikey=SECRETKEY123 failed',
    '{"message":"HTTP request failed.\\nURL: http://127.0.0.1:26100/SECRETKEY123\\nRequest body: {}"}',
  ].join("\n");
  const out = execFileSync("bash", ["-c", `${fn}\nredact_urls`], { input: log, encoding: "utf8" });
  assert.ok(!out.includes("SECRETKEY123"), out);
  assert.ok(out.includes("https://celo.example-rpc.com/…") && out.includes("Request body"), out);
});

test("deploy-mainnet.sh does not start without a business approver", () => {
  const { BUSINESS_APPROVER: _, ...env } = process.env;
  const r = spawnSync("bash", [join(HERE, "deploy-mainnet.sh")], {
    env: { ...env, RPC_URL: "http://127.0.0.1:9", MAINTAINER: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", DEPLOYER: "--ledger" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /BUSINESS_APPROVER: set BUSINESS_APPROVER/);
});

test("verify-deployment.mjs: the business approver is set, and is neither the maintainer nor the deployer", async () => {
  const require = createRequire(join(REPO, "services/indexer/package.json"));
  const { pad, toFunctionSelector, toHex } = require("viem");
  const at = (n) => pad(toHex(n), { size: 20 });
  const [maintainer, deployer, approver] = [at(1), at(2), at(3)];
  // A chain that answers zeros, but for the two roles: every other check fails or
  // passes as it may, and only the approver's lines are read.
  const run = async (chainId, businessApprover) => {
    const roles = { [toFunctionSelector("businessApprover()")]: businessApprover, [toFunctionSelector("deployer()")]: deployer };
    const answer = ({ method, params }) =>
      method === "eth_chainId" ? toHex(chainId)
      : method === "eth_getCode" ? "0x6001"
      : method === "eth_call" ? pad(roles[params[0].data.slice(0, 10)] ?? "0x") + "00".repeat(32 * 9)
      : null;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => {
        const q = JSON.parse(body);
        const one = (x) => ({ jsonrpc: "2.0", id: x.id, result: answer(x) });
        res.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(q) ? q.map(one) : one(q)));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const dir = mkdtempSync(join(tmpdir(), "verify-"));
    const contracts = ["usdt", "iouToken", "sarrafRegistry", "memberRegistry", "reservePool", "kycRegistry", "recoveryModule", "protocolGuard",
      "paymaster", "entryPoint", "cbFactory", "costTreasury", "tankSwap", "shopEscrow", "tomanEscrow", "stepRouter", "sealedPay"];
    writeFileSync(join(dir, "d.json"), JSON.stringify({ chainId, maintainer, ...Object.fromEntries(contracts.map((k, i) => [k, at(100 + i)])) }));
    const out = await new Promise((done) => {
      const p = spawn("node", [join(HERE, "verify-deployment.mjs"), join(dir, "d.json"), `http://127.0.0.1:${server.address().port}`]);
      let text = "";
      for (const s of [p.stdout, p.stderr]) s.on("data", (c) => (text += c));
      p.on("close", () => done(text));
    });
    server.close();
    return out.split("\n").filter((l) => l.includes("business approver")).map((l) => l.trim()[0]).join("");
  };
  assert.equal(await run(42220, approver), "✓✓✓");
  assert.equal(await run(42220, at(0)), "✗✓✓", "unset");
  assert.equal(await run(42220, maintainer), "✓✗✓", "the maintainer");
  assert.equal(await run(42220, deployer), "✓✓✗", "the deployer");
  assert.equal(await run(11142220, at(0)), "✗✓✓", "a testnet too");
  assert.equal(await run(31337, maintainer), "·", "the dev chain's is the maintainer");
});
