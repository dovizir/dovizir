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
// The qa target (local anvil or Celo Sepolia) comes from env.sh, like every qa script.
const [QA_TARGET, CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$QA_TARGET $CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
const PUBLIC_CHAIN = QA_TARGET !== "anvil";
const chain = defineChain({ id: Number(CHAIN_ID), name: QA_TARGET, nativeCurrency: { name: "native", symbol: PUBLIC_CHAIN ? "CELO" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const DEP_FILE = `${DEPLOYMENTS}/${CHAIN_ID}.json`;
mkdirSync(OUT, { recursive: true });
const LOCALE = process.env.E2E_LOCALE ?? "en";
const pub = createPublicClient({ chain, transport: http(RPC) });
const sh = (script, ...args) => execFileSync(`${QA}${script}`, args, { encoding: "utf8" }).trim();
let n = 0;
const shot = async (page, name) => { const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`; await page.screenshot({ path: f, fullPage: true }); console.log(`  📸 ${f}`); };
const step = (s) => console.log(`\n== ${s}`);

async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await context.addInitScript((loc) => { try { localStorage.setItem("dovizir.locale", loc); } catch {} }, LOCALE);
  const page = await context.newPage();
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [${name} console] ${m.text().slice(0, 200)}`); });
  page.on("pageerror", (e) => console.log(`  [${name} pageerror] ${e.message.slice(0, 160)}`));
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

const DONE = Symbol("done"); // a public chain ends the run early, successfully
const browser = await chromium.launch();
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
  console.log("  " + sh("fund.sh", deskAddr, PUBLIC_CHAIN ? "0.5" : "0.01", String(depositUsdt + 10_000)));
  await desk.goto(`${BASE}/desk`);
  await desk.getByText("Become a sarraf").waitFor();
  await desk.getByPlaceholder("0.00").first().fill(String(depositUsdt));
  await shot(desk, "desk-become-sarraf");
  await desk.getByRole("button", { name: "Deposit backing" }).click();
  await desk.waitForFunction(() => !document.body.innerText.includes("Waiting") , null, { timeout: 120_000 }).catch(() => {});
  for (let i = 0; i < 60; i++) {
    const backing = await pub.readContract({ address: JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" })).reservePool,
      abi: [{ type: "function", name: "backingOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "backingOf", args: [deskAddr] });
    if (backing >= BigInt(depositUsdt) * 1_000_000n) { console.log(`  ✓ backing on-chain: ${backing / 1_000_000n} USDT`); break; }
    if (i === 59) throw new Error("deposit never landed");
    await desk.waitForTimeout(2000);
  }
  console.log("  " + sh("warp.sh", "twab")); // 7 days warped on anvil; Celo Sepolia's 15-min window is waited out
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

  step("8. lost phone: a NEW phone gets the SAME account through the desk (72 h)");
  const phone2 = await persona(browser, "new-phone");
  await phone2.goto(`${BASE}/security`);
  await phone2.getByRole("button", { name: "Create a key on this phone" }).click();
  const keyText = (await phone2.getByText(/^dvzkey:0x[0-9a-f]{64}:0x[0-9a-f]{64}$/).first().textContent()).trim();
  await shot(phone2, "new-phone-key");
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(custAddr);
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
  console.log(`  new phone paid 5 from the recovered account → balance ${Number(bal2) / 1e6} USDT (expect 125)`);
  const ok2 = bal2 === 125_000_000n;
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
