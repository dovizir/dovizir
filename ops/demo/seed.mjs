/**
 * The demo's background world, on top of the qa sarraf that the deploy already
 * certified: profile, one member holding well over $2,000, two shops with cash-in
 * switched on, and a posted rial rate. Idempotent. Works on anvil and Celo
 * Sepolia (no cheat codes). Run by demo.sh with tsx (it imports the SDK source)
 * while the indexer is up.
 *
 * These are server-side test accounts: phones make their own passkey accounts.
 * Their keys are generated once into $QA_HOME/demo-keys.env (mode 600).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildCashInTypedData, cashInSettingsPayload } from "../../packages/sdk/src/cashin.ts";
import { buildRampSessionTypedData } from "../../packages/sdk/src/auth.ts";
import { buildIndicativeRateTypedData } from "../../packages/sdk/src/rates.ts";

const req = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const load = (m) => import(pathToFileURL(req.resolve(m)).href);
const { createPublicClient, createWalletClient, defineChain, http, parseAbi } = await load("viem");
const { generatePrivateKey, privateKeyToAccount } = await load("viem/accounts");

const env = (k) => {
  if (!process.env[k]) throw new Error(`${k} is not set: run through ops/demo/demo.sh`);
  return process.env[k];
};
const RPC = env("ANVIL_RPC");
const CHAIN_ID = Number(env("CHAIN_ID"));
const QA_HOME = env("QA_HOME");
const INDEXER = `http://127.0.0.1:${env("INDEXER_PORT")}`;
const dep = JSON.parse(readFileSync(`${QA_HOME}/deployments/${CHAIN_ID}.json`, "utf8"));
const chain = defineChain({
  id: CHAIN_ID,
  name: "demo",
  nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 500 });

const KEYS_FILE = `${QA_HOME}/demo-keys.env`;
if (!existsSync(KEYS_FILE))
  writeFileSync(
    KEYS_FILE,
    ["MEMBER", "SHOP1", "SHOP2"].map((n) => `${n}_KEY=${generatePrivateKey()}`).join("\n") + "\n",
    { mode: 0o600 },
  );
const keys = Object.fromEntries(readFileSync(KEYS_FILE, "utf8").trim().split("\n").map((l) => l.split("=")));
const sarraf = privateKeyToAccount(env("SARRAF_KEY"));
const member = privateKeyToAccount(keys.MEMBER_KEY);
const shops = [keys.SHOP1_KEY, keys.SHOP2_KEY].map((k) => privateKeyToAccount(k));

const abi = parseAbi([
  "function isCertified(address) view returns (bool)",
  "function sarrafOf(address) view returns (address)",
  "function addMember(address)",
  "function tierOf(address) view returns (uint8)",
  "function attest(address,uint8)",
  "function totalBalanceOf(address) view returns (uint256)",
  "function issue(address,uint256)",
]);
const wallet = createWalletClient({ account: sarraf, chain, transport: http(RPC) });
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
async function send(address, functionName, args) {
  // Public RPCs load-balance over replicas that can lag a block: retry a stale nonce.
  for (let i = 0; ; i++) {
    try {
      const hash = await wallet.writeContract({ address, abi, functionName, args });
      const r = await pub.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error(`${functionName} reverted`);
      return;
    } catch (e) {
      if (i >= 5 || !/nonce|already known|underpriced/i.test(String(e.message))) throw e;
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
}

async function api(path, body, token) {
  const r = await fetch(`${INDEXER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
/** The indexer lags the chain by a poll: retry while it does not know yet. */
async function until(what, fn, ok = (r) => r.status < 300) {
  let r;
  for (let i = 0; i < 60; i++) {
    r = await fn();
    if (ok(r)) return r;
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.json)}`);
}

if (!(await read(dep.sarrafRegistry, "isCertified", [sarraf.address])))
  throw new Error(`demo sarraf ${sarraf.address} is not certified yet (demo.sh up certifies it)`);

for (const [who, tier, amount] of [
  [member, 1, 5_000_000000n],
  [shops[0], 2, 500_000000n],
  [shops[1], 2, 500_000000n],
]) {
  if ((await read(dep.memberRegistry, "sarrafOf", [who.address])).toLowerCase() !== sarraf.address.toLowerCase())
    await send(dep.memberRegistry, "addMember", [who.address]);
  if ((await read(dep.kycRegistry, "tierOf", [who.address])) !== tier)
    await send(dep.kycRegistry, "attest", [who.address, tier]);
  if ((await read(dep.iouToken, "totalBalanceOf", [who.address])) === 0n)
    await send(dep.reservePool, "issue", [who.address, amount]);
}
console.log("  ✓ member (5,000 USDT) and two shops (KYC 2, 500 USDT each)");

const profiles = `${QA_HOME}/sarraf-profiles.json`;
const map = existsSync(profiles) ? JSON.parse(readFileSync(profiles, "utf8")) : {};
map[sarraf.address] ??= { name: "صرافی گلستان" };
writeFileSync(profiles, JSON.stringify(map, null, 2) + "\n");

const now = () => Math.floor(Date.now() / 1000);
const t = now();
const rate = {
  sarraf: sarraf.address,
  fiat: "IRR",
  buyRate: "1000000",
  sellRate: "1020000",
  minUsdt: "1",
  maxUsdt: "100000",
  effectiveFrom: t,
  nonce: t,
};
const signature = await sarraf.signTypedData(
  buildIndicativeRateTypedData({ ...rate, effectiveFrom: BigInt(t), nonce: BigInt(t) }, CHAIN_ID, dep.protocolGuard),
);
await until("rate", () => api("/rates", { rate, signature }), (r) => r.status === 201 || r.status === 409);
console.log("  ✓ rial rate posted");

const nonce = (await api("/session/challenge")).json.nonce;
const session = await api("/session", {
  party: sarraf.address,
  nonce,
  signature: await sarraf.signTypedData(
    buildRampSessionTypedData({ party: sarraf.address, purpose: "ramp-read", nonce }, CHAIN_ID, dep.protocolGuard),
  ),
});
if (session.status !== 200) throw new Error(`session: ${JSON.stringify(session.json)}`);
for (const s of shops) {
  const settings = { enabled: true, suspended: false, dailyLimit: "500000000", commissionBps: 50 };
  const shop = s.address.toLowerCase();
  await until(`enable ${shop}`, async () => {
    const expiresAt = now() + 300;
    const sig = await sarraf.signTypedData(
      buildCashInTypedData(
        {
          party: sarraf.address,
          orderId: shop,
          action: "settings",
          payload: cashInSettingsPayload(settings),
          expiresAt: BigInt(expiresAt),
        },
        CHAIN_ID,
        dep.protocolGuard,
      ),
    );
    return api("/cashin/shops", { auth: { expiresAt, signature: sig }, shop, ...settings }, session.json.token);
  });
}
console.log("  ✓ cash-in switched on for both shops");
console.log(`  demo sarraf ${sarraf.address}`);
console.log(`  member ${member.address}\n  shops  ${shops.map((s) => s.address).join(" ")}`);
