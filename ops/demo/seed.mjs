/**
 * The demo's background world, on top of the qa sarraf that the deploy already
 * certified: profile, one member holding well over $2,000, two shops with cash-in
 * switched on, and a posted IRR rate. Idempotent. Works on anvil and Celo
 * Sepolia (no cheat codes). Run by demo.sh with tsx (it imports the SDK source)
 * while the indexer is up.
 *
 * These are server-side test accounts: phones make their own passkey accounts.
 * Their keys are generated once into $QA_HOME/demo-keys.env (mode 600).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { buildCashInTypedData, cashInSettingsPayload } from "../../packages/sdk/src/cashin.ts";
import { buildRampSessionTypedData } from "../../packages/sdk/src/auth.ts";
import { buildIndicativeRateTypedData } from "../../packages/sdk/src/rates.ts";
import { buildHandleActionTypedData, sarrafSlug } from "../../packages/sdk/src/directory.ts";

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

// The deploy's deposit left the sarraf holding its own hawala (50,000); these
// are hand-outs from it, so membership comes first.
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

// Branding: our own artwork, stored the way an admin upload stores it.
const profiles = `${QA_HOME}/sarraf-profiles.json`;
const png = readFileSync(new URL("./assets/golestan.png", import.meta.url));
const logo = `${createHash("sha256").update(png).digest("hex")}.png`;
mkdirSync(`${QA_HOME}/sarraf-logos`, { recursive: true });
writeFileSync(`${QA_HOME}/sarraf-logos/${logo}`, png);
// Only the demo sarraf: entries left by an earlier chain are stale.
writeFileSync(
  profiles,
  JSON.stringify({ [sarraf.address.toLowerCase()]: { name: "صرافی گلستان", logo: `/sarraf-logos/${logo}`, listed: true, issuedAt: Math.floor(Date.now() / 1000) } }, null, 2) + "\n",
);

// Names people can read, and a little payment history between them.
const people = parseAbi(["function safeTransferFrom(address,address,uint256,uint256,bytes)"]);
async function as(account, address, functionName, args) {
  const w = createWalletClient({ account, chain, transport: http(RPC) });
  const hash = await w.writeContract({ address, abi: people, functionName, args });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
}
// Handles are OFF chain (a public handle → wallet registry would expose every
// member): each account signs its claim and the indexer keeps it. No gas.
const named = [[member, "sara-ahmadi"], [shops[0], "nanvaei-saadat"], [shops[1], "miveh-baharan"]];
let fresh = false;
for (const [who, handle] of named) {
  const r = await until(
    `claim @${handle}`,
    async () => {
      const issuedAt = Math.floor(Date.now() / 1000);
      const action = { signer: who.address, account: who.address, handle, action: "claim", issuedAt: BigInt(issuedAt) };
      const signature = await who.signTypedData(buildHandleActionTypedData(action, CHAIN_ID, dep.protocolGuard));
      return api("/directory/handle", { action: { ...action, issuedAt: String(issuedAt) }, signature });
    },
    // 409 has-handle = claimed by an earlier run.
    (res) => res.status === 201 || (res.status === 409 && res.json.handle === handle),
  );
  fresh ||= r.status === 201;
}
console.log("  ✓ handles @sara-ahmadi, @nanvaei-saadat, @miveh-baharan");
if (CHAIN_ID === 31337 && fresh) {
  // Local chain only: gas for the seeded accounts, set directly.
  for (const [who] of named) await pub.request({ method: "anvil_setBalance", params: [who.address, "0xde0b6b3a7640000"] });
  const tranche = BigInt(sarraf.address);
  for (const [from, to, usdt] of [
    [member, shops[0], 4n], [member, shops[1], 18n], [member, shops[0], 3n],
    [shops[1], member, 2n], [member, shops[1], 27n], [member, shops[0], 5n],
  ])
    await as(from, dep.iouToken, "safeTransferFrom", [from.address, to.address, tranche, usdt * 1_000000n, "0x"]);
  console.log("  ✓ payment history between them");
}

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
console.log("  ✓ rate posted: 102,000 toman (signed as 1,020,000 IRR)");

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
console.log(`  invite link: ${env("PUBLIC_ORIGIN")}/welcome?sarraf=${sarrafSlug(sarraf.address)}`);
console.log(`  member ${member.address}\n  shops  ${shops.map((s) => s.address).join(" ")}`);
