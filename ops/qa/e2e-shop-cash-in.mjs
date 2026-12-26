#!/usr/bin/env node
// e2e-shop-cash-in.mjs — shop cash-in (v1.1, flag on) through the UI with
// virtual passkeys, on an anvil FORK of Celo mainnet. FORK ONLY: it funds and
// time-warps with ops/qa/fork/*.sh. Run it against a held dress rehearsal that
// was started with both flags:
//
//   HOLD=1 FEATURE_SHOP_CASH_IN=1 NEXT_PUBLIC_FEATURE_SHOP_CASH_IN=1 ops/prod/dress-rehearsal.sh --quick
//   E2E_RPC=http://127.0.0.1:<APORT> E2E_DEPLOYMENT=$T/prod/deployments/42220.json \
//   E2E_CHROMIUM_ARGS=--ignore-certificate-errors-spki-list=<leaf> OUT=<dir> \
//     node ops/qa/e2e-shop-cash-in.mjs https://localhost:<ROOT_PORT>
//
// The sarraf enables a shop; the customer buys $40 (shop scans the customer) and
// $20 (customer opens the shop's code); $150 and an over-daily order are
// refused; a disputed order is released by the desk. Every new screen is shot
// at 360px in en and fa.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
const pwReq = createRequire("/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
/** SDK sarrafSlug: what an invite link carries. */
const sarrafSlug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");

const BASE = process.argv[2];
const RPC = process.env.E2E_RPC;
const DEP_FILE = process.env.E2E_DEPLOYMENT;
if (!BASE || !RPC || !DEP_FILE) throw new Error("usage: E2E_RPC=… E2E_DEPLOYMENT=… node e2e-shop-cash-in.mjs <baseUrl>");
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error("E2E_RPC must be a local anvil fork");
process.env.FORK_RPC = RPC;
const OUT = process.env.OUT ?? "/tmp/e2e-shop-cash-in";
mkdirSync(OUT, { recursive: true });
const TOOLS = new URL("./fork/", import.meta.url).pathname;
const sh = (script, ...args) => execFileSync(`${TOOLS}${script}`, args, { encoding: "utf8" }).trim();
const DEP = JSON.parse(readFileSync(DEP_FILE, "utf8"));
const chain = defineChain({ id: 42220, name: "celo-fork", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const abi = parseAbi([
  "function totalBalanceOf(address) view returns (uint256)",
  "function floor() view returns (uint256)",
  "function tierOf(address) view returns (uint8)",
  "function tankOf(address) view returns (uint256)",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const balance = (a) => read(DEP.iouToken, "totalBalanceOf", [a]);
const step = (s) => console.log(`\n== ${s}`);
const ok = (s) => console.log(`  ✓ ${s}`);
async function until(f, what, ms = 120_000) {
  const t0 = Date.now();
  for (;;) {
    if (await f()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const problems = [];
const origin = new URL(BASE).origin;
/** Refusals the run provokes on purpose. */
let expecting = null;
let n = 0;
const bearer = new Map(); // persona → last Authorization header

async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => {
    try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {}
  });
  const page = await context.newPage();
  // The step can unmount under the click (the app navigates away from the screen that asked).
  if (name !== "desk") await page.addLocatorHandler(page.getByTestId("words-step"), (d) => d.getByRole("button", { name: /^(Later|بعداً)$/ }).click({ timeout: 5_000 }).catch(() => {}));
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("request", (r) => { const a = r.headers().authorization; if (a) bearer.set(name, a); });
  page.on("response", (r) => {
    const st = r.status();
    const u = new URL(r.url());
    if (st < 400 || u.origin !== origin) return;
    if (expecting && u.pathname.includes(expecting.path) && st === expecting.status) return;
    problems.push(`${name}: ${r.request().method()} ${u.pathname} → ${st}`);
  });
  page.on("dialog", (d) => d.accept());
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  page.setDefaultTimeout(90_000);
  return page;
}
async function accountOf(page) {
  const cred = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  const acct = await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential: cred }), DEP.recoveryModule], version: "1.1" });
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

/** Members and shops never see an address: text, attributes, links and QR payloads. */
async function assertNoAddress(page, where) {
  const html = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    copy.querySelectorAll("script, style").forEach((e) => e.remove());
    copy.querySelectorAll("input, textarea").forEach((e) => e.removeAttribute("value"));
    return copy.outerHTML;
  });
  const hit = html.match(/0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{2,}…/);
  if (hit) problems.push(`PRIVACY ${where}: ${html.slice(Math.max(0, hit.index - 80), hit.index + 60)}`);
}

/** Move inside the running app: a reload would drop the read session and spend the sign-in budget. */
async function go(page, path) {
  if (!page.url().startsWith(BASE)) return page.goto(`${BASE}${path}`);
  await page.evaluate((p) => { history.pushState({}, "", p); dispatchEvent(new PopStateEvent("popstate")); }, path);
}
const setLocale = (page, l) => page.locator('header select:has(option[value="fa"])').selectOption(l);

/** A 360px full-page shot in en and in fa; flags sideways scrolling. */
async function shot(page, name, ready, file = String(++n).padStart(2, "0")) {
  for (const loc of ["en", "fa"]) {
    await setLocale(page, loc);
    await page.locator(ready).first().waitFor();
    await page.waitForTimeout(900);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) problems.push(`${name} ${loc}: page scrolls ${over}px sideways`);
    const f = `${OUT}/${file}-${name}-${loc}.png`;
    await page.screenshot({ path: f, fullPage: true });
    if (!name.startsWith("desk") && !name.startsWith("help-desk")) await assertNoAddress(page, `${name} ${loc}`);
    console.log(`  📸 ${f}`);
  }
  await setLocale(page, "en");
}
const order = (status) => `[data-testid=cashin-order][data-status=${status}]`;

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
try {
  step("setup: a new sarraf deposits, is certified and posts rates");
  const desk = await persona(browser, "desk");
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  const floor = Number(await read(DEP.sarrafRegistry, "floor")) / 1e6;
  const dep = Math.max(50_000, Math.ceil((floor * 1.5) / 1000) * 1000 + 1000);
  // USDT only: the desk's first op swaps some into its own network-fee tank,
  // which then pays for the desk and every member below.
  console.log("  " + sh("fund.sh", deskAddr, "0", String(dep + 10_000)));
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("tank-add").click();
  await until(async () => (await read(DEP.paymaster, "tankOf", [deskAddr])) > 0n, "tank filled from USDT");
  ok("the desk filled its network-fee balance from USDT, holding no coin");
  await desk.reload();
  // Recovery words first: without them the desk cannot deposit 1,000 (IouToken).
  await desk.getByTestId("words-step").getByRole("button", { name: "Write down my 12 words" }).click();
  const dialog = desk.getByTestId("words-setup");
  const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  for (const input of await dialog.locator("[data-testid^=word-check-]").all())
    await input.fill(words[Number((await input.getAttribute("data-testid")).split("-").pop()) - 1]);
  await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  await desk.getByPlaceholder("0.00").first().fill(String(dep));
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  const backingAbi = parseAbi(["function backingOf(address) view returns (uint256)"]);
  await until(async () => (await pub.readContract({ address: DEP.reservePool, abi: backingAbi, functionName: "backingOf", args: [deskAddr] })) > 0n, "deposit");
  console.log("  " + sh("warp.sh", "twab"));
  await desk.reload();
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await desk.getByText("Certified", { exact: true }).first().waitFor();
  // The indexer learns of the certification on its next pass, and each pass re-reads the
  // last REORG_DEPTH (12) blocks: until the event is older than that it can blink out.
  await new Promise((r) => setTimeout(r, 20_000));
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${deskAddr}`)).json()).certifiedOnChain === true, "indexed certification");
  await desk.goto(`${BASE}/desk/rates`);
  await desk.getByLabel(/Buy rate \(Toman/).fill("100000");
  await desk.getByLabel(/Sell rate \(Toman/).fill("102000");
  await desk.getByRole("button", { name: "Sign & publish" }).click();
  await desk.getByText(/Published/).first().waitFor();
  ok(`desk ${deskAddr} certified, sell rate 102,000 toman (1,020,000 rial)`);

  step("setup: a shop and a customer join; the shop gets KYC level 2 and 200 USDT");
  const people = {};
  for (const name of ["shop", "customer"]) {
    const page = await persona(browser, name);
    const addr = await createWallet(page, `/welcome?sarraf=${sarrafSlug(deskAddr)}`, "Join with this sarraf");
    await page.getByText("Ask your sarraf to approve you").waitFor();
    await page.getByLabel(/Your name/).fill(name);
    await page.getByRole("button", { name: "Send request" }).click();
    await page.getByText(/Request sent/).waitFor();
    await desk.goto(`${BASE}/desk/members`);
    await desk.getByRole("button", { name: /Show/ }).first().click();
    await desk.getByText(name, { exact: true }).waitFor();
    await desk.getByRole("button", { name: "Approve" }).first().click();
    await desk.getByText(name, { exact: true }).waitFor({ state: "detached" });
    people[name] = { page, addr };
  }
  const { page: shop, addr: shopAddr } = people.shop;
  const { page: cust, addr: custAddr } = people.customer;
  // The shop names its customer by @handle: it never handles an address.
  const custHandle = `buyer-${custAddr.slice(2, 8).toLowerCase()}`;
  await cust.goto(`${BASE}/`);
  const consent = cust.getByTestId("recovery-consent");
  if (await consent.waitFor({ timeout: 30_000 }).then(() => true, () => false))
    await consent.getByRole("button", { name: "Keep it off" }).click().catch(() => {});
  await cust.getByLabel("Handle").fill(custHandle);
  await cust.getByRole("button", { name: "Claim handle" }).click();
  await cust.getByTestId("my-handle").waitFor();
  const row = desk.locator(`[data-testid=member-kyc-row][data-member="${shopAddr.toLowerCase()}"]`);
  await desk.goto(`${BASE}/desk/members`);
  await row.waitFor();
  await row.locator("select").selectOption({ index: 2 });
  await row.getByRole("button").last().click();
  await until(async () => Number(await read(DEP.kycRegistry, "tierOf", [shopAddr])) === 2, "shop tier 2");
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle / 0x…").fill(shopAddr);
  await desk.getByPlaceholder("0.00").fill("200");
  await desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await balance(shopAddr)) >= 200_000_000n, "issue to the shop");
  ok(`shop ${shopAddr} (tier 2, 200 USDT) · customer ${custAddr}`);

  step("1. the sarraf switches the shop on (limit typed in Persian digits)");
  await go(desk, `/desk/shop-cash-in`);
  await desk.getByPlaceholder("Shop's @handle or address").fill(shopAddr);
  await desk.getByTestId("cashin-desk-limit").fill("");
  await desk.getByTestId("cashin-desk-limit").pressSequentially("۵۰۰");
  await desk.getByTestId("cashin-desk-commission").fill("");
  await desk.getByTestId("cashin-desk-commission").pressSequentially("۰٫۵");
  if ((await desk.getByTestId("cashin-desk-limit").inputValue()) !== "500") throw new Error("Persian digits not accepted");
  await desk.getByTestId("cashin-desk-enable").click();
  await desk.getByTestId("cashin-desk-saved").waitFor();
  await desk.getByTestId("cashin-desk-shop").waitFor();
  ok("switched on: daily 500, commission 0.5%");

  step("2. $150 is refused, and a $40 order is created (Arabic-Indic digits)");
  await go(shop, `/shop-cash-in`);
  await shop.getByTestId("cashin-counter").waitFor();
  const amount = shop.locator("#cashin-amount");
  await shop.getByPlaceholder("Customer's @handle or phone").fill(`@${custHandle}`);
  await amount.fill("150");
  await shop.getByText("Over the limit for one purchase.").waitFor();
  if (!(await shop.getByTestId("cashin-create").isDisabled())) throw new Error("$150 can be submitted");
  // …and the server refuses it too, with the shop's own session.
  const r150 = await fetch(`${BASE}/_indexer/cashin/orders`, { method: "POST",
    headers: { "content-type": "application/json", authorization: bearer.get("shop") },
    body: JSON.stringify({ amount: "150000000", customer: custAddr }) });
  const b150 = await r150.json();
  if (r150.status !== 422 || b150.code !== "per-sale") throw new Error(`$150: ${r150.status} ${JSON.stringify(b150)}`);
  ok("$150 refused by the screen and by the server (422 per-sale)");
  await shot(shop, "shop-counter", "[data-testid=cashin-counter]");
  await shop.getByPlaceholder("Customer's @handle or phone").fill(`@${custHandle}`);
  await amount.fill("");
  await amount.pressSequentially("٤٠");
  if ((await amount.inputValue()) !== "40") throw new Error("Arabic-Indic digits not accepted");
  await shop.getByTestId("cashin-preview").getByText("4,100,400 Toman").waitFor();
  await shop.getByTestId("cashin-create").click();
  await shop.locator(order("PENDING")).waitFor();
  const url1 = new URL(shop.url()).pathname;
  await shot(shop, "shop-order-waiting", order("PENDING"));

  step("3. the customer confirms, the shop takes cash and sends; complete only on the transfer");
  await go(cust, `/`);
  await cust.getByTestId("home-shop-cash-in").waitFor();
  await shot(cust, "customer-home", "[data-testid=home-shop-cash-in]");
  // Full-page shots paint the fixed bottom bar over the middle: show the tile as a phone does.
  await cust.getByTestId("home-shop-cash-in").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await cust.screenshot({ path: `${OUT}/03-customer-home-tile-en.png` });
  await go(cust, `${url1}`);
  await cust.locator(order("PENDING")).waitFor();
  await cust.getByTestId("cashin-fiat").getByText("4,100,400 Toman").waitFor();
  await shot(cust, "customer-order-confirm", order("PENDING"));
  await cust.getByTestId("cashin-confirm").click();
  await cust.locator(order("CONFIRMED")).waitFor();
  await shot(cust, "customer-order-pay-cash", order("CONFIRMED"));
  await shop.locator(order("CONFIRMED")).waitFor();
  const codes = [await shop.getByTestId("cashin-code").textContent(), await cust.getByTestId("cashin-code").textContent()];
  if (codes[0] !== codes[1]) throw new Error(`matching codes differ: ${codes}`);
  await shot(shop, "shop-order-take-cash", order("CONFIRMED"));
  await shop.getByTestId("cashin-received").click();
  await shop.locator(order("CASH_RECEIVED")).waitFor();
  await shot(shop, "shop-order-send", order("CASH_RECEIVED"));
  await cust.locator(order("CASH_RECEIVED")).waitFor();
  if (await cust.getByTestId("cashin-arrived").count()) throw new Error("shown as arrived before the transfer");
  await cust.getByText(/Your hawala has NOT arrived yet/).waitFor();
  await shot(cust, "customer-order-not-arrived", order("CASH_RECEIVED"));
  const before = await balance(custAddr);
  await shop.getByTestId("cashin-send").click();
  await until(async () => (await balance(custAddr)) - before === 40_000_000n, "the hawala");
  await cust.locator(order("COMPLETED")).waitFor();
  await shop.locator(order("COMPLETED")).waitFor();
  ok("$40 complete: customer +40 USDT on-chain, order COMPLETED");
  await shot(cust, "customer-order-arrived", order("COMPLETED"));
  await shot(shop, "shop-order-done", order("COMPLETED"));

  step("4. over the customer's daily limit: $40 + $70 is refused");
  await go(shop, `/shop-cash-in`);
  await shop.getByPlaceholder("Customer's @handle or phone").fill(`@${custHandle}`);
  await shop.locator("#cashin-amount").fill("70");
  expecting = { path: "/cashin/orders", status: 422 };
  await shop.getByTestId("cashin-create").click();
  await shop.getByText("Over the customer's limit for today.").waitFor();
  expecting = null;
  ok("$70 refused: customer-day");
  await shop.screenshot({ path: `${OUT}/${String(++n).padStart(2, "0")}-shop-over-daily-en.png`, fullPage: true });

  step("5. the shop shows its code; the customer opens it ($20)");
  await shop.locator("#cashin-amount").fill("20");
  await shop.getByTestId("cashin-create-open").click();
  await shop.locator(order("PENDING")).waitFor();
  const url2 = new URL(shop.url()).pathname;
  await shot(shop, "shop-order-code", `${order("PENDING")} img`);
  await go(cust, `${url2}`);
  await cust.getByTestId("cashin-confirm").click();
  await cust.locator(order("CONFIRMED")).waitFor();
  await shop.locator(order("CONFIRMED")).waitFor();
  await shop.getByTestId("cashin-received").click();
  await shop.getByTestId("cashin-send").click();
  await cust.locator(order("COMPLETED")).waitFor();
  ok("$20 through the shop's code: COMPLETED");

  step("6. a dispute goes to the desk, which releases it");
  await go(shop, `/shop-cash-in`);
  await shop.getByPlaceholder("Customer's @handle or phone").fill(`@${custHandle}`);
  await shop.locator("#cashin-amount").fill("10");
  await shop.getByTestId("cashin-create").click();
  await shop.locator(order("PENDING")).waitFor();
  const url3 = new URL(shop.url()).pathname;
  await go(cust, `${url3}`);
  await cust.getByTestId("cashin-confirm").click();
  await cust.locator(order("CONFIRMED")).waitFor();
  await cust.getByTestId("cashin-dispute-not-sent").click();
  await cust.locator(order("DISPUTED")).waitFor();
  await shot(cust, "customer-order-disputed", order("DISPUTED"));
  await go(desk, `/desk/shop-cash-in`);
  if (await desk.getByTestId("cashin-desk-load").count()) await desk.getByTestId("cashin-desk-load").click();
  await desk.getByTestId("cashin-release").waitFor();
  await desk.getByTestId("cashin-desk-shop").waitFor();
  await shot(desk, "desk-cash-in", "[data-testid=cashin-desk-order]", "90");
  await desk.getByTestId("cashin-release").click();
  await desk.getByTestId("cashin-release").waitFor({ state: "detached" });
  await cust.locator(order("CANCELLED")).waitFor();
  ok("released by the desk");

  step("7. the customer's list and the help articles");
  await go(cust, `/shop-cash-in`);
  await cust.getByTestId("cashin-limits").waitFor();
  await shot(cust, "customer-list", "[data-testid=cashin-limits]");
  await go(cust, `/help/shopCashIn`);
  await shot(cust, "help-customer", "[data-testid=help-article]");
  await go(desk, `/desk/help/shopCashIn`);
  await shot(desk, "help-desk", "[data-testid=help-article]");
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log(`\nSHOP CASH-IN E2E FAILED`);
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nSHOP CASH-IN E2E OK");
