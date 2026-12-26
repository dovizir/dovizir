#!/usr/bin/env node
// e2e-demo.mjs: the demo script on the demo's LOCAL stack, with virtual
// passkeys: join, a balance well above $2,000, shop cash-in, an offline courier
// note, add/remove a device, and recovery. Screens shot at 360px in en and fa.
// Start the stack first (ops/demo/demo.sh up anvil --fresh), then, with the
// same DEMO_HOME / port variables:
//   OUT=<dir> node ops/demo/e2e-demo.mjs http://localhost:36000
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
const pwReq = createRequire(process.env.PW_PKG ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");

const BASE = process.argv[2] ?? "http://localhost:36000";
if (!/^http:\/\/localhost:\d+$/.test(BASE)) throw new Error("local demo stack only (http://localhost:<port>)");
const HERE = new URL(".", import.meta.url).pathname;
const [RPC, DEPLOYMENTS, QA_HOME] = execFileSync(
  "bash",
  ["-c", `export QA_TARGET=anvil; source ${HERE}env.sh; source ${HERE}../qa/env.sh >/dev/null; echo "$ANVIL_RPC $QA_DEPLOYMENTS $QA_HOME"`],
  { encoding: "utf8" },
).trim().split(" ");
const demo = (...args) => execFileSync(`${HERE}demo.sh`, args, { encoding: "utf8" }).trim();
const OUT = process.env.OUT ?? `${QA_HOME}/e2e`;
mkdirSync(OUT, { recursive: true });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
const chain = defineChain({ id: 31337, name: "demo", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 500 });
const abi = parseAbi([
  "function totalBalanceOf(address) view returns (uint256)",
  "function backingOf(address) view returns (uint256)",
  "function tierOf(address) view returns (uint8)",
  "function sarrafOf(address) view returns (address)",
  "function recovererOf(address) view returns (address)",
  "function hasRecoveryWords(address) view returns (bool)",
  "function isOwnerPublicKey(bytes32,bytes32) view returns (bool)",
  "function tankOf(address) view returns (uint256)",
  "function maintainerFund() view returns (uint256)",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const balance = async (a) => Number(await read(DEP.iouToken, "totalBalanceOf", [a])) / 1e6;
const tankOf = (a) => read(DEP.paymaster, "tankOf", [a]);
const maintainerFund = () => read(DEP.paymaster, "maintainerFund");
// The seeded desk is the public anvil account of ops/qa/env.sh.
const SEEDED = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
/** The desk's fee panel at 390px in Persian; no way to move real money on it. */
async function feePanel(page, name) {
  const panel = page.locator("#fuel");
  await panel.getByTestId("tron-off").waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('header select:has(option[value="fa"])').selectOption("fa");
  await check(page, name, "fa 390");
  const real = await page.evaluate(() => ({
    tron: document.querySelectorAll("[data-testid=tron-add], [data-testid=tron-send], [data-testid=tron-fallback]").length,
    links: [...document.querySelectorAll("a[href]")].map((a) => a.href).filter((h) => /tenet|layerzero|usdt0/i.test(h)),
  }));
  if (real.tron || real.links.length) problems.push(`${name}: the desk offers a real-money route ${JSON.stringify(real)}`);
  const i = String(++n).padStart(2, "0");
  await panel.screenshot({ path: `${OUT}/${i}-${name}-fa-390.png` });
  await page.screenshot({ path: `${OUT}/${i}-${name}-page-fa-390.png`, fullPage: true });
  await page.locator('header select:has(option[value="fa"])').selectOption("en");
  await page.setViewportSize({ width: 360, height: 780 });
  console.log(`  shot ${i}-${name}`);
}
const step = (s) => console.log(`\n== ${s}`);
const ok = (s) => console.log(`  ✓ ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, what, ms = 150_000) {
  const t0 = Date.now();
  for (;;) {
    if (await f()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await sleep(1500);
  }
}

// The invite link names a sarraf by slug (@dovizir/sdk sarrafSlug).
const slugOf = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
const ascii = (s) => s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/\D/g, "");
/** The check code shown under `testid`, as ASCII digits. */
const codeAt = async (page, testid) => ascii(await page.getByTestId(testid).first().textContent());

const problems = [];
// The privacy rule: no member or shop screen holds an address or a transaction
// hash (text, links, attributes, QR payloads). The desk may; the one advanced
// box (own-address) and what a person typed themselves are not ours showing it.
const MEMBER_PAGES = new Set(["customer", "shop", "tablet", "new-phone"]);
const pageNames = new Map();
const LEAKS = [/0x[0-9a-fA-F]{40}/, /0x[0-9a-fA-F]{2,}…/];
async function assertNoAddress(page, where) {
  if (!MEMBER_PAGES.has(pageNames.get(page))) return;
  const html = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    copy.querySelectorAll("script, style, [data-testid=own-address]").forEach((e) => e.remove());
    copy.querySelectorAll("input, textarea").forEach((e) => { e.removeAttribute("value"); e.textContent = ""; });
    return `${location.pathname}${location.search}\n${copy.outerHTML}`;
  });
  for (const re of LEAKS) {
    const hit = html.match(re);
    if (hit) problems.push(`PRIVACY ${where}: "${html.slice(Math.max(0, hit.index - 80), hit.index + 60)}"`);
  }
}
const origin = new URL(BASE).origin;
let n = 0;
async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await context.addInitScript(() => {
    try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {}
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400 && u.origin === origin) problems.push(`${name}: ${r.request().method()} ${u.pathname} → ${r.status()}`);
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  page.setDefaultTimeout(90_000);
  pageNames.set(page, name);
  return page;
}
async function createWallet(page, url, joinLabel) {
  await page.goto(`${BASE}${url}`);
  await page.getByRole("button", { name: joinLabel }).click();
  await page.getByRole("button", { name: "Create my wallet" }).click();
  await page.getByText("Your wallet is ready!").waitFor();
  await page.getByRole("button", { name: "Go to my wallet" }).click();
  const cred = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  return (await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential: cred }), DEP.recoveryModule], version: "1.1" })).address;
}
/**
 * The twelve words, as a tester meets them: the step that opens by itself (or
 * the Recovery page), read the words, type three back, save. An account without
 * them holds under 1,000, so everyone here writes them down first.
 */
async function writeWords(page, addr) {
  await page.getByTestId("words-step").getByRole("button", { name: "Write down my 12 words" }).click();
  const dialog = page.getByTestId("words-setup");
  await dialog.waitFor();
  const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
  if (words.length !== 12) throw new Error(`${words.length} recovery words`);
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  for (const input of await dialog.locator("[data-testid^=word-check-]").all()) {
    const i = Number((await input.getAttribute("data-testid")).split("-").pop());
    await input.fill(words[i - 1]);
  }
  await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  await until(() => read(DEP.recoveryModule, "hasRecoveryWords", [addr]), "recovery words on chain");
}
/** Move inside the running app (works offline, keeps the read session). */
async function go(page, path) {
  if (!page.url().startsWith(BASE)) return page.goto(`${BASE}${path}`);
  await page.evaluate((p) => { history.pushState({}, "", p); dispatchEvent(new PopStateEvent("popstate")); }, path);
}
async function check(page, name, loc) {
  await page.waitForTimeout(900);
  const over = await page.evaluate(() => Math.max(document.documentElement.scrollWidth,
    ...[...document.querySelectorAll("dialog[open]")].map((d) => d.scrollWidth)) - window.innerWidth);
  if (over > 0) problems.push(`${name} ${loc}: page scrolls ${over}px sideways`);
}
/** en + fa through the header's language select (keeps the screen's state). */
async function shot(page, name, ready) {
  const i = String(++n).padStart(2, "0");
  for (const loc of ["en", "fa"]) {
    await page.locator('header select:has(option[value="fa"])').selectOption(loc);
    await page.locator(ready).first().waitFor();
    await check(page, name, loc);
    await assertNoAddress(page, `${name} ${loc}`);
    await page.screenshot({ path: `${OUT}/${i}-${name}-${loc}.png`, fullPage: true });
  }
  await page.locator('header select:has(option[value="fa"])').selectOption("en");
  console.log(`  shot ${i}-${name}`);
}
/** en + fa for full-screen dialogs: reload in each language and open again. */
async function shotDialog(page, name, open) {
  const i = String(++n).padStart(2, "0");
  for (const loc of ["fa", "en"]) {
    await page.evaluate((l) => localStorage.setItem("dovizir.locale", l), loc);
    await page.reload();
    await open(JSON.parse(readFileSync(new URL(`../../apps/spa/src/messages/${loc}.json`, import.meta.url), "utf8")));
    await check(page, name, loc);
    await assertNoAddress(page, `${name} ${loc}`);
    await page.screenshot({ path: `${OUT}/${i}-${name}-${loc}.png` });
  }
  console.log(`  shot ${i}-${name}`);
}

const browser = await chromium.launch();
try {
  step("1. a new sarraf signs up through the desk; rates");
  const desk = await persona(browser, "desk");
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  if ((await tankOf(SEEDED)) === 0n) throw new Error("the seeded desk has an empty tank");
  // Test USDT only, no coin: the desk fills its own tank from the panel.
  console.log("  " + demo("fund", deskAddr, "0", "60000"));
  await desk.goto(`${BASE}/desk`);
  await feePanel(desk, "desk-fee-balance-empty");
  await desk.getByTestId("tank-add").click();
  await desk.getByTestId("tank-status").waitFor({ timeout: 120_000 });
  if ((await tankOf(deskAddr)) === 0n) throw new Error(`top-up: ${await desk.getByTestId("tank-status").innerText()}`);
  if ((await pub.getBalance({ address: deskAddr })) !== 0n) throw new Error("the desk account holds the network's coin");
  ok("the new desk filled its network-fee balance from USDT, holding no coin");
  // The words step opens by itself once there is a balance to pay for it.
  await desk.reload();
  await writeWords(desk, deskAddr);
  await desk.goto(`${BASE}/desk`);
  await feePanel(desk, "desk-fee-balance-filled");
  await desk.goto(`${BASE}/desk`);
  await desk.getByPlaceholder("0.00").first().fill("20000");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await until(async () => (await read(DEP.reservePool, "backingOf", [deskAddr])) > 0n, "deposit");
  await sleep(125_000); // TWAB_WINDOW
  await desk.reload();
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await desk.getByText("Certified", { exact: true }).first().waitFor();
  await sleep(20_000);
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${deskAddr}`)).json()).certifiedOnChain === true, "indexed certification");
  await desk.goto(`${BASE}/desk/rates`);
  await desk.getByLabel(/Buy rate \(Toman/).fill("100000");
  await desk.getByLabel(/Sell rate \(Toman/).fill("102000");
  await desk.getByRole("button", { name: "Sign & publish" }).click();
  await desk.getByText(/Published/).first().waitFor();
  const pushKey = await (await fetch(`${BASE}/_indexer/push/key`)).json();
  if (!pushKey.publicKey && !pushKey.key) throw new Error(`push is off: ${JSON.stringify(pushKey)}`);
  ok(`desk ${deskAddr} certified (2-minute window), rate posted, push key served`);

  step("2. a shop and a customer join; recovery consent; shop KYC 2");
  const people = {};
  for (const name of ["shop", "customer"]) {
    const page = await persona(browser, name);
    const addr = await createWallet(page, `/welcome?sarraf=${slugOf(deskAddr)}`, "Join with this sarraf");
    await page.getByText("Ask your sarraf to approve you").waitFor();
    await page.getByLabel(/Your name/).fill(name);
    await page.getByRole("button", { name: "Send request" }).click();
    await page.getByText(/Request sent/).waitFor();
    await desk.goto(`${BASE}/desk/members`);
    await desk.getByRole("button", { name: /Show/ }).first().click();
    await desk.getByText(name, { exact: true }).waitFor();
    await desk.getByLabel("ID checked").check();
    await desk.getByRole("button", { name: "Approve" }).first().click();
    await desk.getByText(name, { exact: true }).waitFor({ state: "detached" });
    people[name] = { page, addr, handle: `demo-${name}-${addr.slice(2, 6).toLowerCase()}` };
  }
  const { page: shop, addr: shopAddr, handle: shopHandle } = people.shop;
  const { page: cust, addr: custAddr, handle: custHandle } = people.customer;
  for (const [page, addr, on] of [[cust, custAddr, true], [shop, shopAddr, false]]) {
    const consent = page.getByTestId("recovery-consent");
    await page.goto(`${BASE}/`);
    await writeWords(page, addr);
    await consent.waitFor();
    if (on) {
      await shotDialog(page, "recovery-consent", () => consent.waitFor());
      await consent.getByRole("button", { name: "Turn on recovery" }).click();
      const alerts = page.getByTestId("recovery-alerts");
      await alerts.waitFor();
      await alerts.getByRole("button", { name: /^(Done|Continue without alerts)$/ }).click();
      await until(async () => (await read(DEP.recoveryModule, "recovererOf", [addr])).toLowerCase() === deskAddr.toLowerCase(), "recovery on");
    } else {
      await consent.getByRole("button", { name: "Keep it off" }).click();
      await consent.waitFor({ state: "detached" });
    }
  }
  // Members are named by @handle: nobody types an address to pay them.
  for (const [page, handle] of [[cust, custHandle], [shop, shopHandle]]) {
    await page.goto(`${BASE}/`);
    await page.getByText("Choose your @handle").waitFor();
    await page.getByLabel("Handle").fill(handle);
    await page.getByRole("button", { name: "Claim handle" }).click();
    await page.getByText(`@${handle}`).first().waitFor({ timeout: 120_000 });
  }
  const row = desk.locator(`[data-testid=member-kyc-row][data-member="${shopAddr.toLowerCase()}"]`);
  await desk.goto(`${BASE}/desk/members`);
  await row.waitFor();
  await row.locator("select").selectOption({ index: 2 });
  await row.getByRole("button").last().click();
  await until(async () => Number(await read(DEP.kycRegistry, "tierOf", [shopAddr])) === 2, "shop tier 2");
  ok("both members with @handles; customer recovery on by choice; shop tier 2");

  step("3. a balance well above $2,000");
  const toField = JSON.parse(readFileSync(new URL("../../apps/spa/src/messages/en.json", import.meta.url), "utf8")).v1ui.handleOrAddress;
  for (const [to, handle, amount] of [[custAddr, custHandle, "25000"], [shopAddr, shopHandle, "500"]]) {
    await desk.goto(`${BASE}/desk/counter`);
    await desk.getByPlaceholder(toField).fill(`@${handle}`);
    await desk.getByPlaceholder("0.00").fill(amount);
    // The desk deposited 20,000 and holds that much hawala: send 12,000 of it.
    if (amount === "25000") await desk.getByPlaceholder("0.00").fill("12000");
    await desk.getByRole("button", { name: "Send to customer" }).click();
    await until(async () => (await balance(to)) > 0, `issue to ${to}`);
  }
  if ((await balance(custAddr)) !== 12_000) throw new Error(`customer balance ${await balance(custAddr)}`);
  await go(cust, "/");
  await cust.getByTestId("home-courier").waitFor();
  await cust.getByTestId("home-shop-cash-in").waitFor();
  await cust.getByText(/12,?000/).first().waitFor();
  await shot(cust, "home-12000", "[data-testid=home-courier]");
  await desk.goto(`${BASE}/desk/ledger`);
  await desk.locator("[data-testid=ledger-history] li").first().waitFor();
  await shot(desk, "desk-ledger-no-cap", "[data-testid=ledger-history]");
  ok("customer holds 12,000 USDT");

  step("3b. the issuance fee: near $10M, the crossing deposit is free, the next one pays 0.1%");
  const fee = parseAbi(["function feeActivatedAt() view returns (uint64)", "function balanceOf(address) view returns (uint256)"]);
  const activatedAt = () => pub.readContract({ address: DEP.reservePool, abi: fee, functionName: "feeActivatedAt" });
  const treasury = () => pub.readContract({ address: DEP.usdt, abi: fee, functionName: "balanceOf", args: [DEP.feeTreasury] });
  const supply = () => read(DEP.reservePool, "backingOf", [deskAddr]);
  console.log("  " + demo("near-fee"));
  const typeDeposit = async () => {
    await go(desk, "/desk/counter");
    // Let the counter render: hopping back at once can remount the form after the fill.
    await desk.getByPlaceholder(toField).waitFor();
    await go(desk, "/desk");
    await desk.getByTestId("desk-deposit-amount").fill("100");
    await desk.getByTestId("deposit-cost").first().waitFor();
  };
  const deposit100 = async (done) => {
    await typeDeposit();
    await desk.getByRole("button", { name: "Deposit USDT" }).click();
    await until(done, "fee deposit");
  };
  await typeDeposit();
  await shot(desk, "desk-fee-before", "[data-testid=deposit-cost]");
  await deposit100(async () => (await activatedAt()) !== 0n);
  if ((await treasury()) !== 0n) throw new Error("the crossing deposit was charged");
  const before = await supply();
  await sleep(16_000); // the fee card refetches
  await typeDeposit();
  await shot(desk, "desk-fee-active", "[data-testid=deposit-cost]");
  await deposit100(async () => (await treasury()) === 100_000n);
  await until(async () => (await supply()) - before === 99_900_000n, "99.9 hawala minted");
  if ((await balance(custAddr)) !== 12_000) throw new Error("a deposit moved the customer's balance");
  ok("fee active: a sponsored 100 USDT deposit paid 0.1 USDT and minted 99.9 hawala");

  step("4. payment confirmation, then shop cash-in");
  await shotDialog(cust, "confirm-payment", async (m) => {
    await cust.goto(`${BASE}/pay?to=%40${shopHandle}&amount=2500`);
    await cust.getByRole("button", { name: m.v1c.payNow }).click();
    await cust.getByTestId("confirm-payment").getByTestId("first-time").waitFor();
  });
  await cust.getByTestId("confirm-payment").getByRole("button", { name: "Confirm payment" }).click();
  await until(async () => (await balance(shopAddr)) === 3000, "2,500 payment");
  ok("a single 2,500 USDT payment went through after the confirmation");
  const order = (s) => `[data-testid=cashin-order][data-status=${s}]`;
  await go(desk, "/desk/shop-cash-in");
  await desk.getByPlaceholder("Shop's @handle or address").fill(`@${shopHandle}`);
  await desk.getByTestId("cashin-desk-limit").fill("500");
  await desk.getByTestId("cashin-desk-commission").fill("0.5");
  await desk.getByTestId("cashin-desk-enable").click();
  await desk.getByTestId("cashin-desk-saved").waitFor();
  await desk.getByTestId("cashin-desk-shop").waitFor();
  await shot(desk, "desk-shop-cash-in", "[data-testid=cashin-desk-shop]");
  await go(shop, "/shop-cash-in");
  await shop.getByTestId("cashin-counter").waitFor();
  await shop.getByPlaceholder("Customer's @handle or phone").fill(`@${custHandle}`);
  await shop.locator("#cashin-amount").fill("40");
  await shot(shop, "shop-counter", "[data-testid=cashin-counter]");
  await shop.getByTestId("cashin-create").click();
  await shop.locator(order("PENDING")).waitFor();
  const url = new URL(shop.url()).pathname;
  await go(cust, url);
  await cust.locator(order("PENDING")).waitFor();
  await shot(cust, "customer-order-confirm", order("PENDING"));
  await cust.getByTestId("cashin-confirm").click();
  await shop.locator(order("CONFIRMED")).waitFor();
  await shop.getByTestId("cashin-received").click();
  await shop.getByTestId("cashin-send").click();
  await cust.locator(order("COMPLETED")).waitFor();
  await shot(cust, "customer-order-arrived", order("COMPLETED"));
  await until(async () => (await balance(custAddr)) === 9540, "cash-in hawala");
  ok("shop cash-in $40 completed");

  step("5. courier: both opt in, then pay and receive with no network");
  for (const [page, name] of [[cust, "customer"], [shop, "shop"]]) {
    await go(page, "/courier");
    const enable = page.getByTestId("courier-enable");
    await enable.waitFor();
    if (name === "customer") await shot(page, "courier-enable", "[data-testid=courier-enable]");
    await enable.getByRole("button", { name: "Turn on" }).click();
    await page.getByTestId("courier-enabled").waitFor();
  }
  // Load every courier screen once while online (the service worker precaches the chunks).
  await go(cust, "/courier/pay");
  await cust.locator("#courier-to").waitFor();
  await cust.getByText(/Available offline/).waitFor();
  await go(shop, "/courier/receive");
  await shop.getByTestId("courier-scan").waitFor();
  const offlineCode = await shop.getByTestId("courier-pay-code").locator("[data-payload]").getAttribute("data-payload");
  if (!/^dvzp1:[A-Za-z0-9_-]{27}$/.test(offlineCode)) throw new Error(`the offline pay code carries ${offlineCode}`);
  const shopCode = await codeAt(shop, "my-check-code");
  await shot(shop, "courier-offline-pay-code", "[data-testid=courier-pay-code]");
  // Online, a @handle resolves; its check code is the one on the payee's phone.
  await cust.locator("#courier-to").fill(`@${shopHandle}`);
  await cust.getByTestId("courier-payee-code").waitFor();
  if ((await codeAt(cust, "courier-payee-code")) !== shopCode) throw new Error("payer and payee check codes differ (@handle)");
  // The seeded shop never wrote words and holds about 500: 600 more is refused
  // on the send screen, before anything is signed.
  await cust.locator("#courier-to").fill("@nanvaei-saadat");
  await cust.locator("#courier-amount").fill("600");
  await cust.getByTestId("limit-note").waitFor();
  if (await cust.getByTestId("courier-sign").isEnabled()) throw new Error("a note past the payee's holding limit can be signed");
  await shot(cust, "courier-pay-over-limit", "[data-testid=limit-note]");
  await cust.locator("#courier-amount").fill("");
  await cust.locator("#courier-to").fill("");
  await sleep(3000);
  const shopBefore = await balance(shopAddr);
  await cust.context().setOffline(true);
  await shop.context().setOffline(true);
  await cust.locator("#courier-to").fill(offlineCode);
  await cust.locator("#courier-amount").fill("30");
  await shot(cust, "courier-pay-offline", "[data-testid=courier-sign]");
  await cust.getByTestId("courier-sign").click();
  const confirm = cust.getByTestId("confirm-payment");
  await confirm.getByTestId("confirm-offline").waitFor();
  if ((await codeAt(cust, "confirm-code")) !== shopCode) throw new Error("payer and payee check codes differ (offline)");
  await assertNoAddress(cust, "courier confirm offline");
  await cust.screenshot({ path: `${OUT}/${String(++n).padStart(2, "0")}-courier-confirm-offline-en.png` });
  await confirm.getByRole("button", { name: /^(Confirm payment|Pay this new account anyway)$/ }).click();
  await cust.getByTestId("courier-note-ready").waitFor();
  await cust.getByRole("button", { name: "Copy link" }).click();
  const link = await cust.evaluate(() => navigator.clipboard.readText());
  if (!link.includes("/courier/n#")) throw new Error(`note link ${link.slice(0, 60)}`);
  await shot(cust, "courier-note-ready", "[data-testid=courier-note-ready]");
  await shop.locator("#courier-paste").fill(link);
  await shop.getByRole("button", { name: "Open" }).click();
  await shop.getByTestId("courier-note").waitFor();
  if ((await codeAt(shop, "courier-to-code")) !== shopCode) throw new Error("the note does not pay this phone's code");
  await shot(shop, "courier-receive-offline", "[data-testid=courier-note]");
  if ((await balance(shopAddr)) !== shopBefore) throw new Error("moved before going online");
  ok("note signed and received with both phones offline");
  const [tankBefore, fundBefore, seededBefore] = await Promise.all([tankOf(deskAddr), maintainerFund(), tankOf(SEEDED)]);
  await shop.context().setOffline(false);
  await until(async () => (await balance(shopAddr)) - shopBefore === 30, "courier settlement");
  await until(async () => (await tankOf(deskAddr)) < tankBefore, "the relay charged to the payee's sarraf");
  if ((await maintainerFund()) !== fundBefore) problems.push("the maintainer paid for a courier relay");
  if ((await tankOf(SEEDED)) !== seededBefore) problems.push("another sarraf's tank paid for a courier relay");
  await go(shop, "/courier");
  await shop.getByTestId("courier-receive").waitFor();
  await sleep(5000);
  await shot(shop, "courier-hub-settled", "[data-testid=courier-receive]");
  await cust.context().setOffline(false);
  await go(cust, "/courier");
  await cust.getByTestId("courier-pay").waitFor();
  await sleep(5000);
  await shot(cust, "courier-hub-payer", "[data-testid=courier-pay]");
  ok("the payee relayed it, sponsored: +30 USDT");

  step("6. add a device, then remove it");
  const tablet = await persona(browser, "tablet");
  await tablet.goto(`${BASE}/recovery`);
  await tablet.getByRole("button", { name: "Create a key on this phone" }).click();
  const key = (await tablet.getByText(/^dvzkey:[0-9a-f]{64}:[0-9a-f]{64}$/).first().textContent()).trim();
  const code = (await tablet.getByTestId("device-code").textContent()).trim();
  const [x, y] = key.split(":").slice(1).map((h) => `0x${h}`);
  const isOwner = () => read(custAddr, "isOwnerPublicKey", [x, y]);
  const warning = cust.getByTestId("add-device-warning");
  const openWarning = async (m) => {
    await cust.goto(`${BASE}/recovery`);
    await cust.getByTestId("spare-manage").click();
    await cust.getByRole("button", { name: m.v1h.addStart }).click();
    await cust.locator("textarea").fill(key);
    await cust.getByRole("button", { name: m.v1h.addContinue }).click();
    await warning.waitFor();
  };
  await shotDialog(cust, "add-device-warning", openWarning);
  await warning.locator("#add-code").fill(code);
  await warning.getByRole("button", { name: "It is my device: give it full control" }).click();
  await cust.getByText(/^Device added\./).waitFor();
  await until(isOwner, "device owner");
  await cust.locator("[data-testid=owner][data-removable=ok]").waitFor();
  await assertNoAddress(tablet, "tablet security");
  await shot(cust, "devices-list", "[data-testid=devices]");
  await cust.locator("[data-testid=owner][data-removable=ok]").getByRole("button", { name: "Remove" }).click();
  await cust.getByTestId("remove-device-confirm").getByRole("button", { name: "Remove" }).click();
  await cust.getByText("Device removed.").waitFor();
  await until(async () => !(await isOwner()), "device removed");
  ok("added and removed");

  step("7. recovery: a new phone takes the account over after 72 h (warped)");
  const bal = await balance(custAddr);
  const phone2 = await persona(browser, "new-phone");
  await phone2.goto(`${BASE}/recovery`);
  await phone2.getByRole("button", { name: "Create a key on this phone" }).click();
  const key2 = (await phone2.getByText(/^dvzkey:[0-9a-f]{64}:[0-9a-f]{64}$/).first().textContent()).trim();
  const [x2, y2] = key2.split(":").slice(1).map((h) => `0x${h}`);
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(`@${custHandle}`); // the owner knows their handle
  await desk.getByTestId("recovery-resolved").waitFor();
  await desk.getByPlaceholder("dvzkey:…").fill(key2);
  await desk.getByRole("button", { name: /Start recovery/ }).click();
  await desk.getByRole("button", { name: "Withdraw request" }).waitFor();
  console.log("  " + demo("warp", "73h"));
  await desk.reload();
  await desk.getByPlaceholder("0x…").first().fill(`@${custHandle}`);
  await desk.getByRole("button", { name: "Complete recovery" }).click();
  await until(() => read(custAddr, "isOwnerPublicKey", [x2, y2]), "recovery executed");
  await phone2.goto(`${BASE}/recovery`);
  // Scanned from the code the desk's Recovery page shows.
  await phone2.getByTestId("link-address").fill(custAddr);
  await phone2.getByRole("button", { name: "Use my account on this phone" }).click();
  // The recovery removed the words; "Later" if the app asks for new ones at once.
  await phone2.getByTestId("words-step").getByRole("button", { name: "Later" }).click({ timeout: 20_000 }).catch(() => {});
  await phone2.getByText(/9,?510/).first().waitFor();
  await shot(phone2, "recovered-home", "[data-testid=home-courier]");
  ok(`recovered on the new phone; balance ${bal} USDT`);

  step("8. every member and shop screen: no address, fa and en");
  for (const [page, who] of [[phone2, "new-phone"], [shop, "shop"]]) {
    for (const path of ["/", "/recovery", "/pay", "/receive", "/courier", "/courier/pay", "/courier/receive", "/shop-cash-in", "/security", "/orders", "/rates", "/cash-in", "/cash-out", "/help"]) {
      await page.goto(`${BASE}${path}`);
      await page.locator("main").first().waitFor();
      await page.waitForTimeout(1500);
      const full = page.getByTestId("activity-show-full");
      if (await full.count()) await full.click().then(() => page.waitForTimeout(1500));
      const locked = page.getByTestId("receive-locked");
      if (await locked.count()) await locked.getByRole("button").click().then(() => page.waitForTimeout(2000));
      if (["/", "/receive", "/courier", "/courier/pay"].includes(path))
        await shot(page, `sweep-${who}${path.replace(/\//g, "-").replace(/-$/, "-home")}`, "main");
      else await assertNoAddress(page, `${who} ${path}`);
    }
  }
  ok("no address or hash on any of them");

  step("9. a new phone joins the SEEDED desk: its first operation is paid at once");
  const guest = await persona(browser, "guest");
  const guestAddr = await createWallet(guest, `/welcome?sarraf=${slugOf(SEEDED)}`, "Join with this sarraf");
  // The seeded desk is a plain test key (no phone): approve from the chain.
  execFileSync("bash", ["-c", `export QA_TARGET=anvil; source ${HERE}env.sh; source ${HERE}../qa/env.sh >/dev/null; "$HOME/.foundry/bin/cast" send ${DEP.memberRegistry} "addMember(address)" ${guestAddr} --private-key "$SARRAF_KEY" --rpc-url "$ANVIL_RPC" >/dev/null`]);
  const seeded0 = await tankOf(SEEDED);
  await guest.goto(`${BASE}/`);
  await writeWords(guest, guestAddr);
  if (!((await tankOf(SEEDED)) < seeded0)) throw new Error("the seeded desk's tank did not pay");
  ok("sponsored by the seeded desk's tank");

  step("10. the desk takes its network-fee balance back as USDT");
  const usdtOf = () => pub.readContract({ address: DEP.usdt, abi: fee, functionName: "balanceOf", args: [deskAddr] });
  const [had, tank1] = await Promise.all([usdtOf(), tankOf(deskAddr)]);
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("tank-withdraw").click();
  await desk.getByTestId("tank-withdraw-yes").click();
  await desk.getByTestId("tank-status").waitFor({ timeout: 120_000 });
  console.log(`  panel says: ${await desk.getByTestId("tank-status").innerText()}`);
  await until(async () => (await usdtOf()) > had, "take it back", 30_000);
  const [got, tank2] = [(await usdtOf()) - had, await tankOf(deskAddr)];
  // MockTankSwap: 1 USDT (6 dp) = 20 coin. It must pay for the tank, not its stock.
  if (got > tank1 / 20_000_000_000_000n) throw new Error(`took back ${got} USDT units for a tank of ${tank1}`);
  if (got === 0n || tank2 >= tank1 / 10n) throw new Error(`take back: got ${got}, tank ${tank1} -> ${tank2}`);
  await feePanel(desk, "desk-fee-balance-taken-back");
  ok(`took back ${Number(got) / 1e6} USDT`);
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 700)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nDEMO E2E FAILED");
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nDEMO E2E OK");
