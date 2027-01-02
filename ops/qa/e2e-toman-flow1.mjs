#!/usr/bin/env node
// e2e-toman-flow1.mjs — toman flow 1, the QR sale at ANOTHER sarraf's
// representative, through the UI with virtual passkeys, on a LOCAL anvil stack
// (31337) of your own (never the live qa ports):
//
//   export QA_HOME=<dir> ANVIL_PORT=… GUARD_PORT=… INDEXER_PORT=… BUNDLER_PORT=… WEB_PORT=… PUBLIC_ORIGIN=http://localhost:$WEB_PORT
//   ops/qa/deploy-v1.sh --fresh && ops/qa/publish-spa.sh   (indexer with TOMAN_KEEPER_KEY in $QA_HOME/secrets.env)
//   a caddy serving $QA_WWW with /_rpc, /_indexer and /_bundler on $WEB_PORT
//   OUT=<dir> node ops/qa/e2e-toman-flow1.mjs $PUBLIC_ORIGIN
//
// Two sarrafs (A, B) are certified through their desks. A customer of A and a
// shop of B join; A checks the customer's name in person and gives them 20
// USDT of hawala; B appoints the shop as its representative, which registers
// an account, opens, and records 20,000,000 toman B handed it (both sign). The
// customer scans the shop's QR (another sarraf's: B's rate shows), sells 5 USDT
// for 1,450,000 toman (first card payment today: accepted at once), confirms
// with a fingerprint; the shop sees the card, pays, attaches the receipt and
// کد پیگیری; the customer confirms the toman arrived; the escrow pays B. Both
// sides then co-sign the ledger and the shop and B see the same balance, and
// the customer and the shop see the same toman figure. Every new screen is shot
// at 360px in en and fa, and member/shop pages are swept for addresses.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// The qa maintainer (deploy-v1.sh: anvil #2, a PUBLIC dev key) names the desks, as /admin does.
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-toman-flow1.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-toman-flow1";
mkdirSync(OUT, { recursive: true });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
if (!DEP.tomanEscrow) throw new Error("no tomanEscrow in the deployment");
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const abi = parseAbi([
  "function totalBalanceOf(address) view returns (uint256)",
  "function balanceOf(address,uint256) view returns (uint256)",
  "function floor() view returns (uint256)",
  "function tankOf(address) view returns (uint256)",
  "function backingOf(address) view returns (uint256)",
  "function dealCount() view returns (uint256)",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const sh = (s, ...a) => execFileSync(`${QA}${s}`, a, { encoding: "utf8" }).trim();
const sarrafSlug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
let current = "";
const step = (s) => { current = s.split(":")[0]; console.log(`\n== ${s}`); };
const ok = (s) => console.log(`  ✓ ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(f, what, ms = 120_000) {
  const t0 = Date.now();
  for (;;) {
    if (await f().catch(() => false)) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await sleep(1500);
  }
}
/** A 16-digit card number with a valid Luhn check digit. */
function luhnCard(prefix) {
  for (let d = 0; d < 10; d++) {
    const c = prefix + d;
    let sum = 0;
    for (let i = 0; i < 16; i++) {
      let x = Number(c[15 - i]);
      if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
      sum += x;
    }
    if (sum % 10 === 0) return c;
  }
}
const CARD = luhnCard("603799123456789");

const problems = [];
const origin = new URL(BASE).origin;
let expecting = null;
let n = 0;

async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await context.addInitScript(() => {
    try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {}
  });
  const page = await context.newPage();
  if (!name.startsWith("desk")) await page.addLocatorHandler(page.getByTestId("words-step"), (d) => d.getByRole("button", { name: /^(Later|بعداً)$/ }).click({ timeout: 5_000 }).catch(() => {}));
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) console.log(`  [${name} console] ${m.text().slice(0, 200)}`); });
  page.on("response", (r) => {
    const st = r.status();
    const u = new URL(r.url());
    if (st < 400 || u.origin !== origin) return;
    if (expecting && u.pathname.includes(expecting.path) && st === expecting.status) return;
    // 404 on /toman/rep is how a member learns it is not a representative.
    if (st === 404 && /\/_indexer\/toman\/rep$/.test(u.pathname)) return;
    problems.push(`${name} (at "${current}", ${page.url()}): ${r.request().method()} ${u.pathname} → ${st}`);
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
async function assertNoAddress(page, where) {
  const html = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    copy.querySelectorAll("script, style").forEach((e) => e.remove());
    copy.querySelectorAll("input, textarea").forEach((e) => e.removeAttribute("value"));
    return copy.outerHTML;
  });
  const hit = html.match(/0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{64}|0x[0-9a-fA-F]{2,}…/);
  if (hit) problems.push(`PRIVACY ${where}: ${html.slice(Math.max(0, hit.index - 80), hit.index + 80)}`);
}
async function go(page, path) {
  if (!page.url().startsWith(BASE)) return page.goto(`${BASE}${path}`);
  await page.evaluate((p) => { history.pushState({}, "", p); dispatchEvent(new PopStateEvent("popstate")); }, path);
}
const setLocale = (page, l) => page.locator('header select:has(option[value="fa"])').first().selectOption(l);
/** A 360px full-page shot in en and fa; flags sideways scrolling and (members) addresses. */
async function shot(page, name, ready, member = true) {
  const file = String(++n).padStart(2, "0");
  for (const loc of ["en", "fa"]) {
    await setLocale(page, loc);
    await page.locator(ready).first().waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(900);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) problems.push(`${name} ${loc}: page scrolls ${over}px sideways`);
    const f = `${OUT}/${file}-${name}-${loc}.png`;
    await page.screenshot({ path: f, fullPage: true });
    if (member) await assertNoAddress(page, `${name} ${loc}`);
    console.log(`  📸 ${f}`);
  }
  await setLocale(page, "en");
}
const tomanOf = async (loc) => (await loc.getAttribute("data-toman")) ?? "";

/** A desk: wallet, USDT, network-fee tank, recovery words, deposit. Certified later, after one warp for both. */
async function deskUp(browser, name) {
  const desk = await persona(browser, name);
  const addr = await createWallet(desk, "/welcome", "Continue without an invite");
  const floor = Number(await read(DEP.sarrafRegistry, "floor")) / 1e6;
  const dep = Math.max(50_000, Math.ceil((floor * 1.5) / 1000) * 1000 + 1000);
  console.log("  " + sh("fund.sh", addr, "0", String(dep + 10_000)));
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("tank-add").click();
  await until(async () => (await read(DEP.paymaster, "tankOf", [addr])) > 0n, `${name} tank filled`);
  await desk.reload();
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
  await until(async () => (await read(DEP.reservePool, "backingOf", [addr])) > 0n, `${name} deposit`);
  ok(`${name} ${addr}: ${dep} USDT deposited`);
  return { desk, addr };
}
/** The maintainer's signed profile update (/admin/sarraf-profile), so members see the desk's name. */
async function nameDesk(addr, name) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const update = { sarraf: addr, name, logo: "", listed: true, issuedAt };
  const signature = await MAINTAINER.signTypedData({
    domain: { name: "Dovizir Admin", version: "1", chainId: 31337, verifyingContract: DEP.protocolGuard },
    types: { SarrafProfileUpdate: [{ name: "sarraf", type: "address" }, { name: "name", type: "string" }, { name: "logo", type: "string" }, { name: "listed", type: "bool" }, { name: "issuedAt", type: "uint256" }] },
    primaryType: "SarrafProfileUpdate",
    message: { ...update, issuedAt: BigInt(issuedAt) },
  });
  const r = await fetch(`${BASE}/_indexer/admin/sarraf-profile`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ update, signature }) });
  if (!r.ok) throw new Error(`profile for ${name}: ${r.status} ${await r.text()}`);
}
async function certify(d, name, buy, sell) {
  await nameDesk(d.addr, name);
  await d.desk.goto(`${BASE}/desk`);
  sh("approve-business.sh", d.addr); // the business check, done by hand in real life
  await d.desk.getByRole("button", { name: "Evaluate" }).click();
  await d.desk.getByText("Certified", { exact: true }).first().waitFor();
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${d.addr}`)).json()).certifiedOnChain === true, `${name} indexed certification`);
  await sleep(2500); // the rates route reads certification through a 2-second cache
  await d.desk.goto(`${BASE}/desk/rates`);
  await d.desk.getByLabel(/Buy rate \(Toman/).fill(String(buy));
  await d.desk.getByLabel(/Sell rate \(Toman/).fill(String(sell));
  await d.desk.getByRole("button", { name: "Sign & publish" }).click();
  await d.desk.getByText(/Published/).first().waitFor();
  ok(`${name} certified, buys at ${buy.toLocaleString("en-US")} toman`);
}
/** A member joins `desk`'s sarraf through its invite link and is approved; claims a handle. */
async function member(browser, d, name, handle) {
  const page = await persona(browser, name);
  const addr = await createWallet(page, `/welcome?sarraf=${sarrafSlug(d.addr)}`, "Join with this sarraf");
  await page.getByText("Ask your sarraf to approve you").waitFor();
  await page.getByLabel(/Your name/).fill(name);
  await page.getByRole("button", { name: "Send request" }).click();
  await page.getByText(/Request sent/).waitFor();
  await d.desk.goto(`${BASE}/desk/members`);
  await d.desk.getByRole("button", { name: /Show/ }).first().click();
  await d.desk.getByText(name, { exact: true }).waitFor();
  await d.desk.getByTestId("join-level").first().selectOption("1"); // checked the ID
  await d.desk.getByRole("button", { name: "Approve" }).first().click();
  await d.desk.getByText(name, { exact: true }).waitFor({ state: "detached" });
  await page.goto(`${BASE}/`);
  const consent = page.getByTestId("recovery-consent");
  if (await consent.waitFor({ timeout: 30_000 }).then(() => true, () => false))
    await consent.getByRole("button", { name: "Keep it off" }).click().catch(() => {});
  await page.getByLabel("Handle").fill(handle);
  await page.getByRole("button", { name: "Claim handle" }).click();
  await page.getByTestId("my-handle").waitFor();
  return { page, addr };
}

// A small PNG receipt (a real image: the server checks the bytes).
const RECEIPT = `${OUT}/receipt.png`;
writeFileSync(RECEIPT, Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAg0lEQVR42u3QoQ0AAAgDsP1/KBqN4guCaNILmurhQBSIFo1o0aItiBaNaNGiLYgWjWjRohEtGtGiRSNaNKJFi0a0aESLFo1o0YgWLRrRohEtWjSiRSNatGhEi0a0aNGIFo1o0aIRLRrRokUjWjSiRYtGtGhEixaNaNGIFi0a0aIR/ccC635+KBWQY4oAAAAASUVORK5CYII=", "base64"));

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
try {
  step("setup: two sarrafs deposit, are certified and publish rates");
  const A = await deskUp(browser, "deskA");
  const B = await deskUp(browser, "deskB");
  console.log("  " + sh("warp.sh", "twab"));
  await certify(A, "Sarafi Ferdowsi", 285_000, 287_000);
  await certify(B, "Sarafi Golestan", 290_000, 292_000);

  step("setup: a customer of A, a shop of B; A gives the customer 20 USDT");
  const stamp = Date.now().toString(36).slice(-5);
  const { page: cust, addr: custAddr } = await member(browser, A, "customer", `sara-${stamp}`);
  const { page: shop, addr: shopAddr } = await member(browser, B, "shop", `corner-${stamp}`);
  await A.desk.goto(`${BASE}/desk/counter`);
  await A.desk.getByPlaceholder("@handle / 0x…").fill(custAddr);
  await A.desk.getByPlaceholder("0.00").fill("20");
  await A.desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [custAddr])) >= 20_000_000n, "issue to the customer");
  ok(`customer ${custAddr} (A, 20 USDT) · shop ${shopAddr} (B)`);

  step("1. no checked name, no toman deal; A checks the customer's name in person");
  await go(cust, "/my-name");
  await cust.locator("[data-testid=toman-name][data-checked='0']").waitFor();
  await shot(cust, "customer-my-name-unchecked", "[data-testid=toman-name]");
  await A.desk.goto(`${BASE}/desk/names`);
  await A.desk.getByTestId("names-who").fill(custAddr);
  await A.desk.getByTestId("names-name").fill("Sara Karimi");
  await A.desk.getByTestId("names-check").click();
  await A.desk.locator("[data-testid=names-status][data-checked='1']").waitFor();
  await shot(A.desk, "desk-check-names", "[data-testid=names-status]", false);
  await cust.reload();
  await cust.locator("[data-testid=toman-name][data-checked='1']").waitFor();
  await shot(cust, "customer-my-name-checked", "[data-testid=toman-name]");
  ok("name checked in person by A");

  step("2. B appoints the shop; the shop registers an account, opens and records B's 20,000,000 toman");
  await B.desk.goto(`${BASE}/desk/representatives`);
  await B.desk.getByTestId("reps-appoint-who").fill(shopAddr);
  await B.desk.getByTestId("reps-kind").selectOption("shop");
  await B.desk.getByTestId("reps-ceiling").fill("100000000");
  await B.desk.getByTestId("reps-working").fill("10000000");
  await B.desk.getByTestId("reps-pays-card").check();
  await B.desk.getByTestId("reps-pays-pol").check();
  await B.desk.getByTestId("reps-appoint").click();
  const repRow = B.desk.locator(`[data-testid=reps-row][data-rep="${shopAddr.toLowerCase()}"]`);
  await repRow.waitFor();
  await go(shop, "/representative");
  await shop.getByTestId("rep-accounts").waitFor();
  await shop.getByTestId("rep-account-add").click().catch(() => {});
  await shop.getByTestId("rep-account-bank").selectOption({ index: 1 }).catch(async () => shop.getByTestId("rep-account-bank").fill("melli"));
  await shop.getByTestId("rep-account-kind").selectOption("personal");
  await shop.getByTestId("rep-account-pays").check();
  await shop.getByTestId("rep-account-receives").check();
  await shop.getByTestId("rep-account-save").click();
  await shop.getByTestId("rep-account-row").first().waitFor();
  const open = shop.getByTestId("rep-open");
  if ((await open.getAttribute("data-open")) !== "1") await open.click();
  await shop.locator("[data-testid=rep-open][data-open='1']").waitFor();
  await shop.getByTestId("rep-from-sarraf-amount").fill("20000000");
  const accSel = shop.getByTestId("rep-from-sarraf-account");
  if (await accSel.evaluate((e) => e.tagName === "SELECT")) await accSel.selectOption({ index: 0 }).catch(() => {});
  await shop.getByTestId("rep-from-sarraf-save").click();
  await shop.getByTestId("rep-entry").first().waitFor();
  await shop.getByTestId("rep-sign").click();
  await shop.locator("[data-testid=rep-entry][data-signed-rep='1']").first().waitFor();
  await go(B.desk, "/desk/representatives");
  await repRow.getByTestId("reps-sign").click();
  await until(async () => (await tomanOf(repRow.getByTestId("reps-held"))) === "20000000", "B sees 20,000,000 held");
  await shop.reload();
  await until(async () => (await tomanOf(shop.getByTestId("rep-held"))) === "20000000", "the shop sees 20,000,000 held");
  await shot(shop, "rep-section-open", "[data-testid=rep-balance]");
  await shot(B.desk, "desk-representatives", "[data-testid=reps-row]", false);
  const code = await shop.getByTestId("rep-qr").getAttribute("data-code");
  if (!code) throw new Error("no QR code");
  ok(`appointed; 20,000,000 toman held, signed by both; QR code ${code}`);

  step("3. the customer saves a card, scans B's shop: B's rate and the most show before anything is locked");
  await go(cust, "/my-cards");
  await cust.getByTestId("card-add").click().catch(() => {});
  await cust.getByTestId("card-number").fill(CARD);
  await cust.getByTestId("card-holder").fill("Sara Karimi");
  await cust.getByTestId("card-nickname").fill("Melli").catch(() => {});
  await cust.getByTestId("card-save").click();
  await cust.getByTestId("card-row").first().waitFor();
  await shot(cust, "customer-my-cards", "[data-testid=card-row]");
  if ((await cust.evaluate(() => JSON.stringify(localStorage))).includes(CARD)) problems.push("the card number is in localStorage in plain text");
  await go(cust, "/sell-toman");
  await cust.getByTestId("sell-amount").waitFor();
  await shot(cust, "customer-sell-own-sarraf", "[data-testid=sell-amount]");
  await cust.getByTestId("sell-code").fill(`${BASE}/sell-toman?rep=${code}`);
  await cust.getByTestId("sell-code-go").click();
  const terms = cust.locator(`[data-testid=sell-terms][data-rep-handle="corner-${stamp}"]`);
  await terms.waitFor();
  await terms.getByText(/290,000/).first().waitFor();
  await terms.getByText("Sarafi Golestan").first().waitFor();
  await cust.getByTestId("sell-amount").fill("5");
  await cust.getByTestId("sell-toman").getByText("1,450,000").waitFor();
  await shot(cust, "customer-sell-terms", "[data-testid=sell-terms]");
  ok("B's shop and rate (290,000) shown; 5 USDT = 1,450,000 toman");

  step("4. request: first card payment today, accepted at once; the fingerprint puts the hawala in escrow");
  const custBefore = await read(DEP.iouToken, "totalBalanceOf", [custAddr]);
  const bBefore = await read(DEP.iouToken, "totalBalanceOf", [B.addr]);
  await cust.getByTestId("sell-request").click();
  const sale = (st) => cust.locator(`[data-testid=sale][data-state=${st}]`);
  await sale("accepted").waitFor();
  await shot(cust, "customer-sale-accepted", "[data-testid=sale]");
  await cust.getByTestId("sell-confirm").click();
  await sale("funded").waitFor({ timeout: 120_000 });
  if ((await read(DEP.iouToken, "balanceOf", [DEP.tomanEscrow, BigInt(A.addr)])) < 5_000_000n) throw new Error("the escrow does not hold the hawala");
  await shot(cust, "customer-sale-waiting-payment", "[data-testid=sale]");
  ok("5 USDT of A's hawala held by the escrow");

  step("5. the shop pays: card number copied, receipt and کد پیگیری attached, marked sent");
  await go(shop, "/representative");
  const pay = shop.getByTestId("rep-pay");
  await pay.waitFor();
  await pay.getByTestId("rep-card-number").getByText(new RegExp(CARD.replace(/(\d{4})(?=\d)/g, "$1[ -]?"))).first().waitFor().catch(async () => {
    const t = await pay.getByTestId("rep-card-number").textContent();
    if (!t.replace(/\D/g, "").includes(CARD)) throw new Error(`card shown as ${t}`);
  });
  await pay.getByTestId("rep-holder").getByText("Sara Karimi").waitFor();
  await pay.getByTestId("rep-copy-card").click();
  await shot(shop, "rep-to-pay", "[data-testid=rep-pay]");
  await pay.getByTestId("rep-receipt-file").setInputFiles(RECEIPT);
  await pay.getByTestId("rep-code").fill("۸۸۷۶۵۴۳۲۱");
  await pay.getByTestId("rep-mark-sent").click();
  await sale("sent").waitFor({ timeout: 120_000 });
  ok("marked sent on chain with the receipt and tracking-code hashes");

  step("6. the customer sees the receipt and confirms the toman arrived: the escrow pays B");
  await cust.getByTestId("sale-receipt").waitFor();
  await cust.getByTestId("sale-receipt").getByText("887654321").first().waitFor().catch(() => cust.getByTestId("sale-receipt").getByText("۸۸۷۶۵۴۳۲۱").first().waitFor());
  await shot(cust, "customer-sale-sent", "[data-testid=sale]");
  await cust.getByTestId("sale-received").click();
  await sale("done").waitFor({ timeout: 120_000 });
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [B.addr])) - bBefore === 5_000_000n, "B got 5 USDT of hawala");
  if (custBefore - (await read(DEP.iouToken, "totalBalanceOf", [custAddr])) !== 5_000_000n) throw new Error("the customer did not pay 5 USDT");
  await shot(cust, "customer-sale-done", "[data-testid=sale]");
  ok("customer −5 USDT, sarraf B +5 USDT of hawala on chain");

  step("7. both sides co-sign the payment, commission and bank fee: the shop and B see the same balance");
  await go(shop, "/representative");
  await shop.locator("[data-testid=rep-entry][data-signed-rep='0']").first().waitFor();
  await shop.getByTestId("rep-sign").click();
  await until(async () => (await shop.locator("[data-testid=rep-entry][data-signed-rep='0']").count()) === 0, "the shop signed");
  await go(B.desk, "/desk/representatives");
  await repRow.getByTestId("reps-sign").click();
  const want = String(20_000_000 - 1_450_000 - 1_450 - 1_450);
  await until(async () => (await tomanOf(repRow.getByTestId("reps-held"))) === want, `B sees ${want}`);
  await shop.reload();
  await until(async () => (await tomanOf(shop.getByTestId("rep-held"))) === want, `the shop sees ${want}`);
  const repSale = shop.locator("[data-testid=rep-request][data-state=done]").first();
  await repSale.getByText("1,450,000").first().waitFor();
  await cust.getByTestId("sale").getByText("1,450,000").first().waitFor();
  await shot(shop, "rep-section-after-sale", "[data-testid=rep-balance]");
  await shot(B.desk, "desk-representatives-after-sale", "[data-testid=reps-row]", false);
  ok(`held ${want} toman on both sides (20,000,000 − 1,450,000 paid − 1,450 commission − 1,450 bank fee); 1,450,000 on both deal screens`);

  step("8. a request needing the representative's answer (second card payment today) shows the countdown");
  await go(cust, `/sell-toman?rep=${code}`);
  await cust.getByTestId("sell-amount").fill("1");
  await cust.getByTestId("sell-request").click();
  await sale("asking").waitFor();
  await shot(cust, "customer-sale-asking", "[data-testid=sale]");
  await go(shop, "/representative");
  await shop.locator("[data-testid=rep-request][data-state=asking]").first().waitFor();
  await shop.getByTestId("rep-countdown").first().waitFor();
  await shot(shop, "rep-request-countdown", "[data-testid=rep-request][data-state=asking]");
  await shop.getByTestId("rep-reject").first().click();
  await sale("declined").waitFor();
  ok("asked, then rejected: nothing locked");
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nTOMAN FLOW 1 E2E FAILED");
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nTOMAN FLOW 1 E2E OK");
