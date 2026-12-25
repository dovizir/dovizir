#!/usr/bin/env node
// e2e-browser.mjs — the v1 launch flow in a real browser with VIRTUAL PASSKEYS,
// against the live qa site. Every step goes through the app's UI; the only
// tooling is fund.sh (test ETH/USDT for the new desk) and warp.sh (the 7-day
// backing average). Screenshots → $OUT (default scratchpad/e2e).
//   node ops/qa/e2e-browser.mjs [baseUrl]
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
const pwReq = createRequire("/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { defineChain } = vreq("viem");

const BASE = process.argv[2] ?? "https://qa.dovizir.com";
const OUT = process.env.OUT ?? "/tmp/claude-1002/-home-dovizir-dovizir/bd4a486f-5bf2-4215-af1d-1b96f330b640/scratchpad/e2e";
const QA = new URL(".", import.meta.url).pathname;
// Target. Default: the qa target (local anvil or Celo Sepolia) from env.sh, like
// every qa script. E2E_TARGET=celo-fork: an anvil FORK of Celo mainnet (chain
// 42220, real Tether), driven by ops/prod/dress-rehearsal.sh, which sets
//   E2E_RPC (the fork, operator side), E2E_DEPLOYMENT (deployments/42220.json),
//   E2E_MAINTAINER_KEYS (a file with MAINTAINER_KEY=<anvil dev key>);
// funding and time travel then go through the fork-only ops/qa/fork/*.sh.
const FORK = process.env.E2E_TARGET === "celo-fork";
const [QA_TARGET, CHAIN_ID, RPC, DEPLOYMENTS] = FORK
  ? ["celo-fork", "42220", process.env.E2E_RPC, null]
  : execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$QA_TARGET $CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (FORK && (!RPC || !process.env.E2E_DEPLOYMENT)) throw new Error("E2E_TARGET=celo-fork needs E2E_RPC and E2E_DEPLOYMENT");
const PUBLIC_CHAIN = !FORK && QA_TARGET !== "anvil"; // real time: no warp, real gas from a faucet
const CELO = FORK || PUBLIC_CHAIN;
const chain = defineChain({ id: Number(CHAIN_ID), name: QA_TARGET, nativeCurrency: { name: "native", symbol: CELO ? "CELO" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const DEP_FILE = FORK ? process.env.E2E_DEPLOYMENT : `${DEPLOYMENTS}/${CHAIN_ID}.json`;
if (FORK) process.env.FORK_RPC ??= RPC; // for ops/qa/fork/*.sh
const TOOLS = FORK ? `${QA}fork/` : QA; // fund.sh / warp.sh
const MAINTAINER_KEYS = process.env.E2E_MAINTAINER_KEYS ?? `${process.env.HOME}/dovizir-qa/${QA_TARGET}/keys.env`;
// Extra chromium flags, e.g. --ignore-certificate-errors-spki-list for a local `tls internal` site.
const CHROMIUM_ARGS = (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean);
mkdirSync(OUT, { recursive: true });
const LOCALE = process.env.E2E_LOCALE ?? "en";
const pub = createPublicClient({ chain, transport: http(RPC) });
const sh = (script, ...args) => execFileSync(`${TOOLS}${script}`, args, { encoding: "utf8" }).trim();
let n = 0;
const shot = async (page, name) => { const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`; await page.screenshot({ path: f, fullPage: true }); console.log(`  📸 ${f}`); };
const step = (s) => console.log(`\n== ${s}`);

async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await context.addInitScript((loc) => { try { localStorage.setItem("dovizir.locale", loc); } catch {} }, LOCALE);
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [${name} console] ${m.text().slice(0, 200)}`); });
  page.on("pageerror", (e) => console.log(`  [${name} pageerror] ${e.message.slice(0, 160)}`));
  page.on("response", (r) => { if (r.status() === 404) console.log(`  [${name} 404] ${r.url().slice(0, 160)}`); });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  page.setDefaultTimeout(60_000);
  return page;
}
async function accountOf(page) {
  const cred = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  const dep = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const acct = await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential: cred }), dep.recoveryModule], version: "1.1" });
  return acct.address;
}
async function createWallet(page, url, joinLabel) {
  await page.goto(`${BASE}${url}`);
  await page.getByRole("button", { name: joinLabel }).click();
  await page.getByRole("button", { name: "Create my wallet" }).click();
  await page.getByText("Your wallet is ready!").waitFor();
  await page.getByRole("button", { name: "Go to my wallet" }).click();
  return accountOf(page);
}

// The maintainer is a browser/hardware wallet, not a passkey: an injected
// EIP-1193 provider backed by the TESTNET maintainer key from qa's keys.env
// (never printed). Signing happens in Node; reads go straight to the RPC.
async function maintainerPage(browser) {
  const { privateKeyToAccount } = vreq("viem/accounts");
  const key = execFileSync("bash", ["-c", `source "${MAINTAINER_KEYS}" && printf %s "$MAINTAINER_KEY"`], { encoding: "utf8" });
  const acct = privateKeyToAccount(key);
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript((loc) => { try { localStorage.setItem("dovizir.locale", loc); } catch {} }, LOCALE);
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [maintainer console] ${m.text().slice(0, 200)}`); });
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [acct.address];
    if (method === "eth_chainId") return "0x" + Number(CHAIN_ID).toString(16);
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return acct.signMessage({ message: { raw: params[0] } });
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
  await page.addInitScript(() => {
    const ls = {};
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []),
      on: (e, f) => { (ls[e] ??= []).push(f); }, removeListener: (e, f) => { ls[e] = (ls[e] ?? []).filter((x) => x !== f); } };
  });
  page.setDefaultTimeout(60_000);
  return page;
}

// Gas for the desk's pre-certification (unsponsored) deposit. Mainnet Celo's
// 200 gwei base fee needs far more than Celo Sepolia; see E2E_DESK_NATIVE.
const NATIVE_FOR_DESK = process.env.E2E_DESK_NATIVE ?? (FORK ? "1.5" : PUBLIC_CHAIN ? "0.5" : "0.01");
const DONE = Symbol("done"); // a public chain ends the run early, successfully
const browser = await chromium.launch({ args: CHROMIUM_ARGS });
try {
  step("1. a new sarraf signs up THROUGH THE DESK (passkey account)");
  const desk = await persona(browser, "desk");
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  console.log(`  desk account ${deskAddr}`);
  // The floor is min(TVL/5, $1M) and includes our own deposit: d ≥ TVL/4 ≈ 1.25 × floor.
  const DEP = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const floor0 = await pub.readContract({ address: DEP.sarrafRegistry, abi: [{ type: "function", name: "floor", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }], functionName: "floor" });
  const depositUsdt = Math.max(50_000, Math.ceil((Number(floor0) / 1e6) * 1.5 / 1000) * 1000 + 1000);
  console.log(`  floor now ${Number(floor0) / 1e6} → depositing ${depositUsdt}`);
  console.log("  " + sh("fund.sh", deskAddr, NATIVE_FOR_DESK, String(depositUsdt + 10_000)));
  const native0 = await pub.getBalance({ address: deskAddr });
  await desk.goto(`${BASE}/desk`);
  await desk.getByText("Become a sarraf").waitFor();
  await desk.getByPlaceholder("0.00").first().fill(String(depositUsdt));
  await shot(desk, "desk-become-sarraf");
  await desk.getByRole("button", { name: "Deposit backing" }).click();
  await desk.waitForFunction(() => !document.body.innerText.includes("Waiting") , null, { timeout: 120_000 }).catch(() => {});
  for (let i = 0; i < 60; i++) {
    const backing = await pub.readContract({ address: JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" })).reservePool,
      abi: [{ type: "function", name: "backingOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "backingOf", args: [deskAddr] });
    if (backing >= BigInt(depositUsdt) * 1_000_000n) {
      const spent = native0 - (await pub.getBalance({ address: deskAddr }));
      console.log(`  ✓ backing on-chain: ${backing / 1_000_000n} USDT (the desk paid ${Number(spent) / 1e18} ${chain.nativeCurrency.symbol} gas, unsponsored)`);
      break;
    }
    if (i === 59) throw new Error("deposit never landed");
    await desk.waitForTimeout(2000);
  }
  console.log("  " + sh("warp.sh", "twab")); // 7 days warped on anvil and the Celo fork; Celo Sepolia's 15-min window is waited out
  await desk.reload();
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await desk.getByText("Certified", { exact: true }).first().waitFor({ timeout: 120_000 });
  await shot(desk, "desk-certified");

  step("2. a customer opens the desk's invite link and creates a passkey wallet");
  const cust = await persona(browser, "customer");
  const custAddr = await createWallet(cust, `/welcome?sarraf=${deskAddr}`, "Join with this sarraf");
  console.log(`  customer account ${custAddr}`);
  await cust.getByText("Ask your sarraf to approve you").waitFor();
  await cust.getByLabel(/Your name/).fill("Sara Karimi");
  await cust.getByRole("button", { name: "Send request" }).click();
  await cust.getByText(/Request sent/).waitFor();
  await shot(cust, "customer-awaiting-approval");

  step("3. the desk approves the request (ID checked)");
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByRole("button", { name: /Show requests|Show/ }).first().click();
  await desk.getByText("Sara Karimi").waitFor();
  await desk.getByLabel("ID checked").check();
  await shot(desk, "desk-join-queue");
  await desk.getByRole("button", { name: "Approve" }).first().click();
  await desk.getByText("Sara Karimi").waitFor({ state: "detached", timeout: 120_000 });
  console.log("  ✓ approved");

  step("4. the customer (a shop) claims a handle — first sponsored op also opts into recovery");
  await cust.goto(`${BASE}/`);
  await cust.getByText("Choose your @handle").waitFor({ timeout: 60_000 });
  const handle = `shop-${custAddr.slice(2, 7).toLowerCase()}`;
  await cust.getByPlaceholder(/handle|shop/i).first().fill(handle).catch(async () => cust.locator("input").first().fill(handle));
  await cust.getByRole("button", { name: "Claim handle" }).click();
  await cust.getByText(`@${handle}`).first().waitFor({ timeout: 120_000 });
  await shot(cust, "customer-handle");

  step("5. counter cash-in: the desk issues 150 USDT to @handle");
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle / 0x…").fill(`@${handle}`);
  await desk.getByPlaceholder("0.00").fill("150");
  await desk.getByRole("button", { name: "Issue to customer" }).click();
  for (let i = 0; ; i++) { // a live chain takes seconds: wait for the issuance on-chain
    const d = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
    const b = await pub.readContract({ address: d.iouToken, abi: [{ type: "function", name: "totalBalanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "totalBalanceOf", args: [custAddr] });
    if (b >= 150_000_000n) break;
    if (i > 60) throw new Error("cash-in never landed");
    await desk.waitForTimeout(2000);
  }
  await shot(desk, "desk-counter-issue");

  step("6. the customer sees the balance and pays 20 USDT back to the desk (cash-out)");
  await cust.goto(`${BASE}/pay?to=${deskAddr}&amount=20`);
  await shot(cust, "customer-pay");
  await cust.getByRole("button", { name: "Pay now" }).click();
  await cust.getByText("Paid").first().waitFor({ timeout: 120_000 });
  await shot(cust, "customer-paid");

  step("7. checks on-chain");
  const dep = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const r = (address, sig, args) => pub.readContract({ address, abi: [{ type: "function", name: sig[0], stateMutability: "view", inputs: sig[1].map((t) => ({ type: t })), outputs: [{ type: sig[2] }] }], functionName: sig[0], args });
  const bal = await r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [custAddr]);
  const rec = await r(dep.recoveryModule, ["recovererOf", ["address"], "address"], [custAddr]);
  const res = await r(dep.handleRegistry, ["resolve", ["string"], "address"], [handle]);
  const eth = await pub.getBalance({ address: custAddr });
  console.log(`  customer balance ${Number(bal) / 1e6} USDT (expect 130), recoverer ${rec}, @${handle} → ${res}, customer ETH ${eth}`);
  const ok = bal === 130_000_000n && rec.toLowerCase() === deskAddr.toLowerCase() && res.toLowerCase() === custAddr.toLowerCase() && eth === 0n;
  const modOwner = await r(custAddr, ["isOwnerAddress", ["address"], "bool"], [dep.recoveryModule]);
  console.log(`  RecoveryModule is an owner of the customer account: ${modOwner}`);
  if (!ok || !modOwner) throw new Error("on-chain state after step 6 is wrong");

  step("7b. desk posts rates → the customer sees the rial balance; cash surfaces default to own sarraf");
  await desk.goto(`${BASE}/desk/rates`);
  await desk.getByLabel(/Buy rate/).fill("1000000");
  await desk.getByLabel(/Sell rate/).fill("1020000");
  await desk.getByLabel(/^Min /).fill("1").catch(() => {});
  await desk.getByLabel(/^Max /).fill("2000").catch(() => {});
  await desk.getByRole("button", { name: "Sign & publish" }).click();
  await desk.getByText(/Published/).first().waitFor({ timeout: 60_000 });
  await cust.goto(`${BASE}/`);
  await cust.getByTestId("balance-irr").waitFor({ timeout: 60_000 });
  console.log(`  ✓ rial balance: ${(await cust.getByTestId("balance-irr").textContent()).trim()}`);
  // Recent activity lists the cash-in and the payment (served by the indexer).
  await cust.getByText("Received", { exact: true }).first().waitFor({ timeout: 60_000 });
  await cust.getByText("Sent", { exact: true }).first().waitFor({ timeout: 60_000 });
  console.log("  ✓ recent activity lists the cash-in (Received) and the payment (Sent)");
  await shot(cust, "customer-balance-irr");
  await cust.goto(`${BASE}/cash-in`);
  await cust.locator("[data-testid=ramp-sarraf][data-source=own]").waitFor();
  await cust.goto(`${BASE}/cash-out`);
  await cust.locator("#cashout-amount").fill("100");
  await cust.getByTestId("cashout-fee").filter({ hasText: "0.9" }).waitFor();
  await cust.getByTestId("cashout-net").filter({ hasText: "99.1" }).waitFor();
  await shot(cust, "customer-cashout-fee");
  console.log("  ✓ cash-in/out default to own sarraf; cash-out shows fee 0.90 / net 99.10 on 100");

  step("7c. the desk redeems the 20 paid back: outstanding −20, fee 0.18");
  const R2 = (sig, args) => r(dep.reservePool, sig, args);
  const out0 = await R2(["outstandingOf", ["address"], "uint256"], [deskAddr]);
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByTestId("desk-pay-code").waitFor();
  await desk.getByTestId("desk-redeem-amount").fill("20");
  await desk.getByTestId("desk-redeem-fee").filter({ hasText: "0.18" }).waitFor();
  await shot(desk, "desk-redeem-quote");
  await desk.getByRole("button", { name: /Redeem 20/ }).click();
  for (let i = 0; ; i++) {
    const out1 = await R2(["outstandingOf", ["address"], "uint256"], [deskAddr]);
    if (out0 - out1 === 20_000_000n) { console.log(`  ✓ outstanding ${Number(out0) / 1e6} → ${Number(out1) / 1e6}`); break; }
    if (i > 60) throw new Error(`desk redeem never landed (outstanding ${out1})`);
    await desk.waitForTimeout(2000);
  }
  await desk.goto(`${BASE}/desk/ledger`);
  await desk.locator("[data-testid=ledger-history] li[data-kind=redeem]").first().waitFor({ timeout: 90_000 });
  await shot(desk, "desk-ledger");
  console.log("  ✓ ledger lists the redeem");

  step("7d. the desk raises the customer's KYC level to 2");
  await desk.goto(`${BASE}/desk/members`);
  const row = desk.locator(`[data-testid=member-kyc-row][data-member="${custAddr.toLowerCase()}"]`);
  await row.waitFor({ timeout: 60_000 });
  await row.locator("select").selectOption({ index: 2 });
  await row.getByRole("button").last().click();
  for (let i = 0; ; i++) {
    const tier = await r(dep.kycRegistry, ["tierOf", ["address"], "uint8"], [custAddr]);
    if (Number(tier) === 2) { console.log("  ✓ KycRegistry.tierOf(customer) = 2"); break; }
    if (i > 60) throw new Error(`KYC level never set (tier ${tier})`);
    await desk.waitForTimeout(2000);
  }

  step("7e. admin: every sarraf is listed by the indexer");
  const list = await (await fetch(`${BASE}/_indexer/admin/sarrafs`)).json();
  const rows = Array.isArray(list) ? list : (list.sarrafs ?? list.rows ?? []);
  const mine = rows.find((x) => String(x.address ?? x.sarraf ?? "").toLowerCase() === deskAddr.toLowerCase());
  if (!mine) throw new Error(`desk missing from /admin/sarrafs (${rows.length} rows)`);
  console.log(`  ✓ /admin/sarrafs lists ${rows.length} sarrafs, including this desk`);

  step("7f. remote cash-in by bank transfer: quote → accept → desk bank → receipt → desk confirms & issues");
  const balOf = (a) => r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [a]);
  const before = await balOf(custAddr);
  await cust.goto(`${BASE}/cash-in`);
  await cust.locator("#cashin-amount").fill("50");
  await cust.getByRole("button", { name: "Request firm quote" }).click();
  await desk.goto(`${BASE}/desk/rfq`);
  await desk.getByRole("button", { name: "Sign & send quote" }).first().click({ timeout: 90_000 });
  // "Quote sent" flashes only until the inbox refetch moves the RFQ to Quoted: wait on the customer instead.
  await cust.getByRole("button", { name: "Accept quote" }).click({ timeout: 90_000 });
  await desk.goto(`${BASE}/desk/orders`);
  await desk.getByPlaceholder("Bank / card number, account name").first().fill("Bank Melli · 6037 9911 2233 4455 · Golestan Exchange", { timeout: 90_000 });
  await desk.getByRole("button", { name: "Share details" }).first().click();
  await cust.getByText(/6037 9911 2233 4455/).first().waitFor({ timeout: 90_000 });
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await cust.locator("input[type=file]").first().setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: PNG });
  await cust.getByText(/Receipt uploaded/).first().waitFor({ timeout: 90_000 });
  await shot(cust, "customer-cashin-receipt");
  await desk.reload();
  await desk.getByRole("button", { name: "Confirm & issue" }).first().click({ timeout: 90_000 });
  for (let i = 0; ; i++) {
    const now = await balOf(custAddr);
    if (now - before === 50_000_000n) { console.log(`  ✓ remote cash-in settled on-chain: ${Number(before) / 1e6} → ${Number(now) / 1e6}`); break; }
    if (i > 60) throw new Error(`remote cash-in never issued (balance ${now})`);
    await desk.waitForTimeout(2000);
  }
  await cust.getByText(/credited to your wallet/).first().waitFor({ timeout: 90_000 });
  await shot(cust, "customer-cashin-settled");
  await shot(desk, "desk-orders-settled");

  step("7f2. remote cash-out by card: quote (priced on the net) → accept → customer sends on-chain → desk pays & uploads receipt");
  const digits = (t) => Number(String(t).replace(/[^0-9]/g, ""));
  const beforeOut = await balOf(custAddr);
  await cust.goto(`${BASE}/cash-out`);
  await cust.locator("#cashout-amount").fill("30");
  const indicative = digits(await cust.getByText(/^Indicative: ~/).first().textContent({ timeout: 60_000 }));
  await cust.locator("#cashout-bank").fill("6037 9911 0000 1234 · Sara Ahmadi");
  await cust.getByRole("button", { name: "Request firm quote" }).click();
  await desk.goto(`${BASE}/desk/rfq`);
  await desk.getByRole("button", { name: "Sign & send quote" }).first().click({ timeout: 90_000 });
  // "Quote sent" flashes only until the inbox refetch moves the RFQ to Quoted: wait on the customer instead.
  await cust.getByRole("button", { name: "Accept quote" }).waitFor({ timeout: 90_000 });
  const firm = digits(await cust.getByText("You receive").locator("xpath=following-sibling::span").first().textContent());
  console.log(firm === indicative
    ? `  ✓ desk's suggested quote = the customer's net figure (${firm} IRR, after the 0.9% fee)`
    : `  ✗ desk quote ${firm} ≠ customer's net indicative ${indicative}`);
  await shot(cust, "customer-cashout-quote");
  await cust.getByRole("button", { name: "Accept quote" }).click();
  await cust.getByRole("button", { name: "Send USDT on-chain" }).click({ timeout: 90_000 });
  await cust.getByText(/Sent — waiting for the sarraf/).first().waitFor({ timeout: 120_000 });
  for (let i = 0; ; i++) {
    const now = await balOf(custAddr);
    if (beforeOut - now === 30_000_000n) { console.log(`  ✓ customer sent 30 on-chain: ${Number(beforeOut) / 1e6} → ${Number(now) / 1e6}`); break; }
    if (i > 60) throw new Error(`cash-out send never landed (balance ${now})`);
    await cust.waitForTimeout(2000);
  }
  await desk.goto(`${BASE}/desk/orders`);
  await desk.getByRole("button", { name: "Confirm payout receipt" }).first().waitFor({ timeout: 90_000 });
  await desk.getByText(/6037 9911 0000 1234/).first().waitFor();
  await desk.locator("input[type=file]").first().setInputFiles({ name: "payout.png", mimeType: "image/png", buffer: PNG });
  await cust.getByText(/Done — the sarraf paid your account/).first().waitFor({ timeout: 90_000 });
  await desk.reload();
  await desk.getByText(/6037 9911 0000 1234/).first().waitFor();
  if (await desk.getByRole("button", { name: "Confirm payout receipt" }).count()) throw new Error("desk still sees the cash-out as open");
  console.log("  ✓ remote cash-out SETTLED (payout receipt on file)");
  await shot(cust, "customer-cashout-settled");
  await shot(desk, "desk-cashout-settled");

  step("7g. admin: the maintainer (browser wallet) sees every sarraf and brands this desk");
  const adm = await maintainerPage(browser);
  await adm.goto(`${BASE}/admin`);
  await adm.getByRole("button", { name: "Use a browser / hardware wallet" }).click();
  const table = adm.getByTestId("all-sarrafs");
  await table.waitFor({ timeout: 90_000 });
  const deskRow = table.locator("tbody tr", { hasText: deskAddr.toLowerCase().slice(-4) }).first();
  await deskRow.getByRole("button", { name: "Edit" }).click();
  const brand = `Golestan Exchange ${handle}`;
  await adm.getByLabel("Display name").fill(brand);
  await adm.getByLabel("Upload image").check();
  await adm.locator("#profile-editor input[type=file]").setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: PNG });
  await adm.getByRole("button", { name: "Sign and save" }).click();
  await adm.getByText("Saved.").waitFor({ timeout: 60_000 });
  const prof = (await (await fetch(`${BASE}/_indexer/sarraf/${deskAddr}/profile`)).json()).profile;
  if (prof?.name !== brand || !prof?.logo) throw new Error(`profile not saved: ${JSON.stringify(prof)}`);
  await table.getByText(brand).waitFor({ timeout: 60_000 });
  console.log(`  ✓ /admin lists ${await table.locator("tbody tr").count()} sarrafs; desk branded "${brand}" with a logo (indexer agrees)`);
  await shot(adm, "admin-desk-branded");

  step("8. lost phone: a NEW phone gets the SAME account through the desk (72 h)");
  const phone2 = await persona(browser, "new-phone");
  await phone2.goto(`${BASE}/security`);
  await phone2.getByRole("button", { name: "Create a key on this phone" }).click();
  const keyText = (await phone2.getByText(/^dvzkey:0x[0-9a-f]{64}:0x[0-9a-f]{64}$/).first().textContent()).trim();
  await shot(phone2, "new-phone-key");
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(`@${handle}`); // the owner knows their handle, not their address
  await desk.getByTestId("recovery-resolved").waitFor();
  await desk.getByPlaceholder("dvzkey:0x…:0x…").fill(keyText);
  await desk.getByRole("button", { name: /Start recovery/ }).click();
  await desk.getByRole("button", { name: "Withdraw request" }).waitFor({ timeout: 120_000 });
  await shot(desk, "desk-recovery-started");
  await cust.goto(`${BASE}/`);
  await cust.getByText(/Someone started a recovery/).waitFor();
  await shot(cust, "old-phone-recovery-banner");
  if (PUBLIC_CHAIN) {
    // A public chain's 72-hour delay can't be skipped: prove the request is
    // live and that the desk can withdraw it, then stop here.
    await desk.getByRole("button", { name: "Withdraw request" }).click();
    for (let i = 0; ; i++) {
      const req = await pub.readContract({ address: dep.recoveryModule, abi: [{ type: "function", name: "requestOf", stateMutability: "view", inputs: [{ type: "address" }],
        outputs: [{ type: "tuple", components: [{ name: "x", type: "bytes32" }, { name: "y", type: "bytes32" }, { name: "readyAt", type: "uint64" }, { name: "initiatedBy", type: "address" }, { name: "cursor", type: "uint64" }, { name: "started", type: "bool" }] }] }], functionName: "requestOf", args: [custAddr] });
      if (req.readyAt === 0n) break;
      if (i > 60) throw new Error("recovery request never withdrawn");
      await desk.waitForTimeout(2000);
    }
    console.log(`  ✓ recovery started, seen by the old phone, withdrawn by the desk (72 h execution: anvil only)\n\nBROWSER E2E OK (${QA_TARGET})`);
    throw DONE;
  }
  console.log("  " + sh("warp.sh", "73h"));
  await desk.reload();
  await desk.getByPlaceholder("0x…").first().fill(custAddr);
  await desk.getByRole("button", { name: "Complete recovery" }).click();
  for (let i = 0; ; i++) {
    const req = await pub.readContract({ address: dep.recoveryModule, abi: [{ type: "function", name: "requestOf", stateMutability: "view", inputs: [{ type: "address" }],
      outputs: [{ type: "tuple", components: [{ name: "x", type: "bytes32" }, { name: "y", type: "bytes32" }, { name: "readyAt", type: "uint64" }, { name: "initiatedBy", type: "address" }, { name: "cursor", type: "uint64" }, { name: "started", type: "bool" }] }] }], functionName: "requestOf", args: [custAddr] });
    if (req.readyAt === 0n) break;
    if (i > 60) throw new Error("recovery never completed");
    await desk.waitForTimeout(2000);
  }
  console.log("  ✓ recovery executed on-chain");
  await phone2.goto(`${BASE}/security`);
  await phone2.getByPlaceholder("0x…").last().fill(custAddr);
  await phone2.getByRole("button", { name: "Use my account on this phone" }).click();
  await phone2.getByText(`@${handle}`).first().waitFor({ timeout: 60_000 });
  await shot(phone2, "new-phone-same-account");
  await phone2.goto(`${BASE}/pay?to=${deskAddr}&amount=5`);
  await phone2.getByRole("button", { name: "Pay now" }).click();
  await phone2.getByText("Paid").first().waitFor({ timeout: 120_000 });
  const bal2 = await r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [custAddr]);
  console.log(`  new phone paid 5 from the recovered account → balance ${Number(bal2) / 1e6} USDT (expect 145)`);
  const ok2 = bal2 === 145_000_000n;
  console.log(ok2 ? "\nBROWSER E2E OK" : "\nBROWSER E2E FAILED");
  process.exitCode = ok2 ? 0 : 1;
} catch (e) {
  if (e === DONE) { process.exitCode = 0; } else {
  console.log(`\nFAILED: ${e.message.split("\n").slice(0, 4).join(" / ")}`);
  for (const p of browser.contexts().flatMap((c) => c.pages())) await shot(p, "failure").catch(() => {});
  process.exitCode = 1;
  }
} finally {
  await browser.close();
}
