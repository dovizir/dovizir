#!/usr/bin/env node
// e2e-recovery.mjs — every account recovery path in a real browser with VIRTUAL
// PASSKEYS, on a LOCAL anvil stack (31337): recovery words (with the no-words
// 1,000 limit), a spare device, the sarraf, phone + email (dev code sender and
// the maintainer's review page) and a hardware wallet (an injected EIP-1193
// wallet holding an anvil dev key). Also screenshots the Recovery page at phone
// width in Persian and English → $OUT.
//   source ops/qa/env.sh (with your ports); node ops/qa/e2e-recovery.mjs <baseUrl>
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { confirmAction } from "./confirm-action.mjs";

const require_ = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = require_("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, http, parseAbi, keccak256, toBytes, zeroAddress, defineChain } = vreq("viem");
const { privateKeyToAccount } = vreq("viem/accounts");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-recovery.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS, OUTBOX, RECOVERY_KEY] = execFileSync("bash", ["-c",
  `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS $RECOVERY_DEV_OUTBOX $RECOVERY_KEY"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
const OUT = process.env.OUT ?? "/tmp/dovizir-e2e-recovery";
mkdirSync(OUT, { recursive: true });
// A code left over from an earlier run must never be read as this run's.
rmSync(OUTBOX, { force: true });
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
const sh = (s, ...a) => execFileSync(`${QA}${s}`, a, { encoding: "utf8" }).trim();
const sarrafSlug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
const step = (s) => console.log(`\n== ${s}`);
const ok = (s) => console.log(`  ✓ ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const abi = parseAbi([
  "function isOwnerAddress(address) view returns (bool)",
  "function isOwnerPublicKey(bytes32,bytes32) view returns (bool)",
  "function ownerCount() view returns (uint256)",
  "function totalBalanceOf(address) view returns (uint256)",
  "function hasRecoveryWords(address) view returns (bool)",
  "function backupKeyOf(address,uint8) view returns (address)",
  "function recovererOf(address) view returns (address)",
  "function dovizirRecoveryOf(address) view returns (bool)",
  "function isCertified(address) view returns (bool)",
  "function isMember(address) view returns (bool)",
  "function tankOf(address) view returns (uint256)",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
async function until(fn, what, ms = 120_000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(1000);
  }
}

const problems = [];
const sentBodies = []; // every request body and URL any page sent, to prove no words left a device
function watch(page, name) {
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [${name} console] ${m.text().slice(0, 200)}`); });
  page.on("request", (r) => sentBodies.push(`${r.url()} ${r.postData() ?? ""}`));
}
const personas = new Map();
async function persona(browser, name, { locale = "en", viewport = { width: 390, height: 844 }, wallet } = {}) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
  await context.addInitScript((l) => { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", l); }, locale);
  const page = await context.newPage();
  watch(page, name);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  if (wallet) await injectWallet(page, wallet);
  page.setDefaultTimeout(90_000);
  personas.set(name, page);
  return page;
}
/** An EIP-1193 browser wallet holding an anvil dev key: the "hardware wallet" and the maintainer's signer. */
async function injectWallet(page, key) {
  const acct = privateKeyToAccount(key);
  const wallet = createWalletClient({ account: acct, chain, transport: http(RPC) });
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [acct.address];
    if (method === "eth_chainId") return "0x7a69";
    if (method.startsWith("wallet_")) return method.endsWith("Permissions") ? [{ parentCapability: "eth_accounts" }] : null;
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return acct.signMessage({ message: { raw: params[0] } });
    if (method === "eth_sendTransaction") {
      const t = params[0];
      return wallet.sendTransaction({ to: t.to, data: t.data, value: t.value ? BigInt(t.value) : 0n });
    }
    const j = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) }).then((r) => r.json());
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
  await page.addInitScript(() => {
    const on = {};
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []),
      on: (e, f) => { (on[e] ??= []).push(f); }, removeListener: (e, f) => { on[e] = (on[e] ?? []).filter((x) => x !== f); } };
  });
  return acct.address;
}

let n = 0;
const shot = async (page, name, fullPage = true) => {
  const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: f, fullPage });
  console.log(`  📸 ${f}`);
};
/** The same page at 390px in Persian then English; no sideways scroll. */
async function bothLocales(page, path, name, ready) {
  for (const loc of ["fa", "en"]) {
    await page.evaluate((l) => localStorage.setItem("dovizir.locale", l), loc);
    await page.goto(`${BASE}${path}`);
    await ready();
    await page.waitForTimeout(1500);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    if (wide > page.viewportSize().width) problems.push(`${name} ${loc}: horizontal scroll ${wide}px`);
    await shot(page, `${name}-${loc}`);
  }
}

async function accountOf(page) {
  const cred = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  return (await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential: cred }), DEP.recoveryModule], version: "1.1" })).address;
}
async function createWallet(page, url, joinLabel) {
  await page.goto(`${BASE}${url}`);
  await page.getByRole("button", { name: joinLabel }).click();
  await page.getByRole("button", { name: "Create my wallet" }).click();
  await page.getByText("Your wallet is ready!").waitFor();
  await page.getByRole("button", { name: "Go to my wallet" }).click();
  return accountOf(page);
}
/** In the open words dialog: read the words, confirm three, save. Returns them. */
async function writeWords(page, name) {
  const dialog = page.getByTestId("words-setup");
  await dialog.waitFor();
  const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
  if (words.length !== 12) throw new Error(`${words.length} words`);
  if (name) await shot(page, name, false);
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  for (const input of await dialog.locator("[data-testid^=word-check-]").all()) {
    const i = Number((await input.getAttribute("data-testid")).split("-").pop());
    await input.fill(words[i - 1]);
  }
  await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  return words.join(" ");
}
const newPhoneKey = async (page) => {
  await page.getByRole("button", { name: "Create a key on this phone" }).click();
  await page.getByTestId("device-code").waitFor();
  return page.evaluate(() => JSON.parse(localStorage.getItem("dovizir.v1c.pending-key")).publicKey);
};
const xy = (publicKey) => { const h = publicKey.slice(-128); return [`0x${h.slice(0, 64)}`, `0x${h.slice(64)}`]; };
const isOwnerKey = (account, publicKey) => read(account, "isOwnerPublicKey", xy(publicKey));
const linkedHere = async (page, account) => {
  await until(async () => (await page.evaluate(() => JSON.parse(localStorage.getItem("dovizir.passkey.linked-account"))?.address))?.toLowerCase() === account.toLowerCase(), "the new phone uses the account");
};

const browser = await chromium.launch();
try {
  step("desk: a new sarraf; recovery words come before the deposit");
  const desk = await persona(browser, "desk");
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  // USDT only: the desk's first op swaps some into its own network-fee tank,
  // and only then can the words setup be paid for.
  sh("fund.sh", deskAddr, "0", "100000");
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("tank-add").click();
  await until(async () => (await read(DEP.paymaster, "tankOf", [deskAddr])) > 0n, "tank filled from USDT");
  ok("the desk filled its network-fee balance from USDT, holding no coin");
  await desk.reload();
  const intro = desk.getByTestId("words-step");
  await intro.waitFor();
  await shot(desk, "desk-words-step", false);
  await intro.getByRole("button", { name: "Later" }).click();
  await desk.getByTestId("words-banner").waitFor();
  await desk.getByTestId("desk-deposit-amount").fill("50000");
  await desk.getByTestId("limit-note").waitFor();
  if (await desk.getByRole("button", { name: "Deposit USDT" }).isEnabled()) throw new Error("a deposit reaching 1,000 is offered without words");
  await shot(desk, "desk-deposit-blocked");
  ok("Later keeps a banner; a 50,000 deposit is refused before sending");
  await desk.getByTestId("words-banner").click();
  await desk.getByTestId("method-words").getByRole("button", { name: "Write down my 12 words" }).click();
  await writeWords(desk);
  await until(() => read(DEP.recoveryModule, "hasRecoveryWords", [deskAddr]), "desk words on chain");
  ok("desk words are an owner and recorded (paid from its own tank before certification)");
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("desk-deposit-amount").fill("50000");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [deskAddr])) >= 49_950_000_000n, "deposit"); // less the 0.1% charge
  sh("warp.sh", "twab");
  await desk.reload();
  sh("approve-business.sh", deskAddr); // the business check, done by hand in real life
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await until(() => read(DEP.sarrafRegistry, "isCertified", [deskAddr]), "certified");
  ok("deposit and certification after the words");

  step("member: joins, is asked for the words, postpones; cannot be given 1,000");
  await until(async () => (await fetch(`${BASE}/_indexer/sarraf-slug/${sarrafSlug(deskAddr)}`)).ok, "the indexer knows the desk");
  const cust = await persona(browser, "customer");
  const custAddr = await createWallet(cust, `/welcome?sarraf=${sarrafSlug(deskAddr)}`, "Join with this sarraf");
  await cust.getByLabel(/Your name/).fill("Sara Karimi");
  await cust.getByRole("button", { name: "Send request" }).click();
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByRole("button", { name: /Show requests|Show/ }).first().click();
  await desk.getByText("Sara Karimi").waitFor();
  await desk.getByTestId("join-level").first().selectOption("1");
  await desk.getByRole("button", { name: "Approve" }).first().click();
  await until(() => read(DEP.memberRegistry, "isMember", [custAddr]), "approved");
  await cust.goto(`${BASE}/`);
  await cust.getByTestId("words-step").waitFor();
  await shot(cust, "member-words-step", false);
  await cust.getByTestId("words-step").getByRole("button", { name: "Later" }).click();
  await cust.getByTestId("recovery-consent").getByRole("button", { name: "Keep it off" }).click();
  await cust.getByText("Choose your @handle").waitFor();
  const handle = `sara-${custAddr.slice(2, 7).toLowerCase()}`;
  await cust.getByLabel("Handle").fill(handle);
  await cust.getByRole("button", { name: "Claim handle" }).click();
  await cust.getByText(`@${handle}`).first().waitFor({ timeout: 120_000 });
  await cust.getByTestId("words-banner").waitFor();
  ok("the reminder stays on the member's screens");

  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle or account address").first().fill(`@${handle}`).catch(async () => desk.locator("main input").first().fill(`@${handle}`));
  await desk.getByPlaceholder("0.00").first().fill("1500");
  await desk.getByTestId("limit-note").waitFor();
  const note = await desk.getByTestId("limit-note").innerText();
  if (/\d/.test(note)) throw new Error(`the payer note carries a number: ${note}`);
  if (await desk.getByRole("button", { name: /Send hawala|Send|Issue/ }).first().isEnabled()) throw new Error("the desk can send past the limit");
  await shot(desk, "desk-recipient-blocked");
  ok("the desk is told before sending, with no balance in the message");

  step("member: writes the words; the limit is gone and removal is blocked from 1,000");
  await cust.goto(`${BASE}/recovery`);
  await bothLocales(cust, "/recovery", "recovery-page", () => cust.getByTestId("method-words").waitFor());
  await cust.getByTestId("method-words").getByRole("button", { name: "Write down my 12 words" }).click();
  const words = await writeWords(cust, "member-words-shown");
  await until(() => read(DEP.recoveryModule, "hasRecoveryWords", [custAddr]), "member words on chain");
  ok("member words on: sponsored, in one operation");
  await desk.goto(`${BASE}/desk/counter`);
  await desk.locator("main input").first().fill(`@${handle}`);
  await desk.getByPlaceholder("0.00").first().fill("1500");
  await desk.getByRole("button", { name: /Send hawala|Send|Issue/ }).first().click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [custAddr])) === 1_500_000_000n, "1500 received");
  await cust.reload();
  await cust.getByTestId("words-remove-blocked").waitFor();
  if (await cust.getByTestId("words-banner").count()) throw new Error("banner still shown");
  ok("1,500 received; the app will not remove the words");

  step("LOST PHONE with the twelve words (a fresh browser)");
  const phone2 = await persona(browser, "new-phone-words");
  await phone2.goto(`${BASE}/recovery`);
  await bothLocales(phone2, "/recovery", "lost-phone-page", () => phone2.getByTestId("lost-words-input").waitFor());
  await phone2.getByTestId("lost-words-input").fill("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon");
  await phone2.getByText("not valid recovery words").waitFor();
  await phone2.getByTestId("lost-words-input").fill(words);
  await phone2.getByRole("button", { name: "Find my account" }).click();
  await phone2.getByTestId("lost-words-take").click();
  await linkedHere(phone2, custAddr);
  if ((await read(custAddr, "ownerCount")) !== 3n) throw new Error(`owners ${await read(custAddr, "ownerCount")}: want module, words, new phone`);
  if (!(await read(DEP.recoveryModule, "hasRecoveryWords", [custAddr]))) throw new Error("words lost");
  const first = words.split(" ").slice(0, 3).join(" ");
  const leaked = sentBodies.filter((b) => b.includes(first) || b.includes(words.replace(/ /g, "%20")) || b.includes(Buffer.from(words).toString("hex")));
  if (leaked.length) throw new Error(`the words left a device: ${leaked[0].slice(0, 120)}`);
  await phone2.getByText("+1500").first().waitFor();
  ok("the new phone holds the account; the old one was removed; no request carried the words");

  step("SPARE DEVICE, added from the Recovery page");
  const tablet = await persona(browser, "tablet");
  await tablet.goto(`${BASE}/recovery`);
  const tabletKey = await newPhoneKey(tablet);
  const payload = await tablet.locator("p.break-all").filter({ hasText: "dvzkey:" }).textContent();
  const code = (await tablet.getByTestId("device-code").textContent()).trim();
  await phone2.goto(`${BASE}/recovery`);
  await phone2.getByTestId("spare-manage").click();
  await phone2.getByRole("button", { name: "Add a device" }).click();
  await phone2.locator("textarea").first().fill(payload.trim());
  await phone2.getByRole("button", { name: "Continue" }).click();
  await phone2.getByTestId("add-device-warning").locator("input").fill(code);
  await phone2.getByRole("button", { name: "It is my device: give it full control" }).click();
  await until(() => isOwnerKey(custAddr, tabletKey), "tablet added");
  await tablet.getByTestId("link-address").fill(custAddr);
  await tablet.getByRole("button", { name: "Use my account on this phone" }).click();
  await linkedHere(tablet, custAddr);
  ok("second device added and linked");

  step("SARRAF recovery (72 h); it removes the words and the app says so");
  await phone2.goto(`${BASE}/recovery`);
  await phone2.getByTestId("method-sarraf").getByRole("button", { name: "Turn on recovery by my sarraf" }).click();
  await phone2.getByTestId("recovery-consent").getByRole("button", { name: "Turn on recovery" }).click();
  await phone2.getByTestId("recovery-alerts").getByRole("button", { name: /Done|Continue without alerts/ }).click();
  await until(async () => (await read(DEP.recoveryModule, "recovererOf", [custAddr])) !== zeroAddress, "sarraf opted in");
  const phone3 = await persona(browser, "new-phone-sarraf");
  await phone3.goto(`${BASE}/recovery`);
  const k3 = await newPhoneKey(phone3);
  const payload3 = await phone3.locator("p.break-all").filter({ hasText: "dvzkey:" }).textContent();
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByLabel("Customer account").fill(`@${handle}`);
  await desk.locator("textarea").first().fill(payload3.trim());
  await desk.getByRole("button", { name: /Start recovery/ }).click();
  await desk.getByRole("button", { name: "Complete recovery" }).waitFor();
  sh("warp.sh", "72h");
  await desk.reload();
  await desk.getByLabel("Customer account").fill(`@${handle}`);
  await desk.getByRole("button", { name: "Complete recovery" }).click();
  await until(() => isOwnerKey(custAddr, k3), "sarraf recovery executed");
  if (await read(DEP.recoveryModule, "hasRecoveryWords", [custAddr])) throw new Error("words survived a recovery");
  await phone3.getByTestId("link-address").fill(custAddr);
  await phone3.getByRole("button", { name: "Use my account on this phone" }).click();
  await linkedHere(phone3, custAddr);
  await phone3.goto(`${BASE}/recovery`);
  await phone3.getByTestId("method-words").getByText("A recovery removed it").waitFor();
  await phone3.getByTestId("words-banner").waitFor({ state: "detached" }).catch(() => {});
  await shot(phone3, "after-sarraf-recovery");
  ok("account moved; the words were removed and the app asks for new ones");
  await phone3.getByTestId("method-words").getByRole("button", { name: "Write down my 12 words" }).click();
  await writeWords(phone3);
  await until(() => read(DEP.recoveryModule, "hasRecoveryWords", [custAddr]), "new words");
  ok("new words set up");

  step("DOVIZIR recovery: phone + email, the maintainer's review, 7 days");
  const code_ = (channel, to, kind) => JSON.stringify([channel, to, kind]);
  const lastCode = async (channel, kind) => {
    let found;
    await until(async () => {
      found = readFileSync(OUTBOX, "utf8").trim().split("\n").map(JSON.parse).reverse().find((m) => m.channel === channel && m.kind === kind);
      return !!found;
    }, `code ${code_(channel, "", kind)}`);
    return found.code;
  };
  const PHONE = "+989121234567", EMAIL = "sara@example.com";
  await phone3.goto(`${BASE}/recovery`);
  const dz = phone3.getByTestId("method-dovizir");
  await dz.getByRole("button", { name: "Turn on" }).click();
  if (await dz.getByTestId("rec-phone").count()) throw new Error("contacts asked before the risk was accepted");
  await dz.getByTestId("rec-ack").check();
  await dz.getByTestId("rec-phone").fill(PHONE);
  await dz.getByTestId("rec-email").fill(EMAIL);
  await dz.getByRole("button", { name: "Send the codes" }).click();
  await dz.getByTestId("rec-code-phone").fill(await lastCode("sms", "setup-code"));
  await dz.getByTestId("rec-code-email").fill(await lastCode("email", "setup-code"));
  await dz.getByRole("button", { name: "Confirm and turn on" }).click();
  await until(() => read(DEP.recoveryModule, "dovizirRecoveryOf", [custAddr]), "opted in on chain");
  await shot(phone3, "dovizir-on");
  ok("risk accepted, both codes entered, switched on");
  const phone4 = await persona(browser, "new-phone-dovizir");
  await phone4.goto(`${BASE}/recovery`);
  const lost = phone4.locator("#lost-dovizir");
  await lost.getByTestId("rec-phone").fill(PHONE);
  await lost.getByTestId("rec-email").fill(EMAIL);
  await lost.getByRole("button", { name: "Send the codes" }).click();
  await lost.getByTestId("rec-code-phone").fill(await lastCode("sms", "recover-code"));
  await lost.getByTestId("rec-code-email").fill(await lastCode("email", "recover-code"));
  await lost.getByRole("button", { name: "Send the recovery request" }).click();
  await lost.getByTestId("request-state").waitFor();
  const k4 = await phone4.evaluate(() => JSON.parse(localStorage.getItem("dovizir.v1c.pending-key")).publicKey);
  ok("request queued");
  const admin = await persona(browser, "maintainer", { viewport: { width: 1000, height: 900 }, wallet: RECOVERY_KEY });
  await admin.goto(`${BASE}/admin?tab=recovery`);
  await admin.getByTestId("admin-browser-wallet").click();
  const row = admin.getByTestId("recovery-request");
  await row.waitFor();
  const read12 = (await phone4.getByTestId("review-code").textContent()).trim();
  if (!/^\d{4} \d{4} \d{4}$/.test(read12) || !(await row.innerText()).includes(read12)) throw new Error("the reviewer's code differs from the new phone's");
  await row.getByTestId("admin-checked").check();
  await shot(admin, "admin-queue");
  await row.getByTestId("admin-start").click();
  await confirmAction(row);
  await row.getByRole("button", { name: "Complete the recovery" }).waitFor();
  await phone3.goto(`${BASE}/`);
  await phone3.locator("#cancel-recovery").first().waitFor({ timeout: 60_000 }).catch(async () => { await phone3.goto(`${BASE}/recovery`); await phone3.locator("#cancel-recovery").waitFor(); });
  await shot(phone3, "owner-sees-pending-dovizir");
  ok("the owner's phone shows the pending recovery with a cancel button");
  await phone3.goto(`${BASE}/recovery`);
  await phone3.locator("#cancel-recovery button").click();
  await phone3.locator("#cancel-recovery").waitFor({ state: "detached" });
  await until(async () => (await phone4.getByTestId("request-state").getAttribute("data-state")) === "cancelled", "new phone sees the veto", 60_000);
  ok("the owner vetoed it (sponsored); the new phone says cancelled");
  // Again, this time unopposed.
  await lost.getByRole("button", { name: "Start again" }).click();
  await lost.getByTestId("rec-phone").fill(PHONE);
  await lost.getByTestId("rec-email").fill(EMAIL);
  await lost.getByRole("button", { name: "Send the codes" }).click();
  await sleep(1500);
  await lost.getByTestId("rec-code-phone").fill(await lastCode("sms", "recover-code"));
  await lost.getByTestId("rec-code-email").fill(await lastCode("email", "recover-code"));
  await lost.getByRole("button", { name: "Send the recovery request" }).click();
  await lost.getByTestId("request-state").waitFor();
  await admin.reload();
  await admin.getByTestId("recovery-request").waitFor();
  await admin.getByTestId("admin-checked").check();
  await admin.getByTestId("admin-start").click();
  await confirmAction(admin);
  await admin.getByRole("button", { name: "Complete the recovery" }).waitFor();
  sh("warp.sh", "7d");
  await admin.reload();
  await admin.getByRole("button", { name: "Complete the recovery" }).click();
  await confirmAction(admin);
  await until(() => isOwnerKey(custAddr, k4), "Dovizir recovery executed");
  await phone4.reload();
  await phone4.locator("#lost-dovizir").getByRole("button", { name: "Use my account on this phone" }).click();
  await linkedHere(phone4, custAddr);
  ok("after 7 days the maintainer completed it and the new phone holds the account");

  step("HARDWARE WALLET on the desk, then a lost desk phone");
  const HW_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"; // anvil #4, public
  await injectWallet(desk, HW_KEY);
  const hw = privateKeyToAccount(HW_KEY).address;
  await desk.goto(`${BASE}/desk/account-recovery`);
  const card = desk.getByTestId("method-hardware");
  await card.getByRole("button", { name: "Connect the hardware wallet" }).click();
  await card.getByTestId("hw-ack").check();
  await card.getByRole("button", { name: "Sign and add it" }).click();
  await until(() => read(deskAddr, "isOwnerAddress", [hw]), "hardware wallet is an owner");
  await card.getByTestId("hardware-address").waitFor();
  await shot(desk, "desk-recovery-page");
  await bothLocales(desk, "/desk/account-recovery", "desk-recovery", () => desk.getByTestId("method-hardware").waitFor());
  const desk2 = await persona(browser, "new-desk", { wallet: HW_KEY });
  await desk2.goto(`${BASE}/desk/account-recovery`);
  const dk = await newPhoneKey(desk2);
  const hwLost = desk2.locator("#lost-hardware");
  await hwLost.getByRole("button", { name: "Connect the hardware wallet" }).click();
  await hwLost.getByTestId("lost-hardware-take").click();
  await until(() => isOwnerKey(deskAddr, dk), "hardware wallet added the new passkey");
  await linkedHere(desk2, deskAddr);
  ok("the hardware wallet called the account directly and the new desk phone holds it");

  if (problems.length) throw new Error(problems.join("\n"));
  console.log("\nRECOVERY E2E OK");
} catch (e) {
  console.log(`\nRECOVERY E2E FAILED: ${e.message}`);
  for (const [name, page] of personas) await page.screenshot({ path: `${OUT}/fail-${name}.png`, fullPage: true }).catch(() => {});
  if (problems.length) console.log(problems.join("\n"));
  process.exitCode = 1;
} finally {
  await browser.close();
}
