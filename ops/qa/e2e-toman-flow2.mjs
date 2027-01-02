#!/usr/bin/env node
// e2e-toman-flow2.mjs — toman flow 2 (a customer BUYS hawala with toman at a
// representative) and settling with the sarraf, through the UI with virtual
// passkeys, on a LOCAL anvil stack (31337) of your own (never the live qa ports):
//
//   export QA_HOME=<dir> ANVIL_PORT=… GUARD_PORT=… INDEXER_PORT=… BUNDLER_PORT=… WEB_PORT=… PUBLIC_ORIGIN=http://localhost:$WEB_PORT
//   ops/qa/deploy-v1.sh --fresh && ops/qa/publish-spa.sh   (indexer with TOMAN_KEEPER_KEY in $QA_HOME/secrets.env)
//   a caddy serving $QA_WWW with /_rpc, /_indexer and /_bundler on $WEB_PORT (e2e-origin.Caddyfile)
//   OUT=<dir> node ops/qa/e2e-toman-flow2.mjs $PUBLIC_ORIGIN
//
// One sarraf (B) is certified; a customer and a shop join it. B checks the
// customer's name, gives the shop 20 USDT of hawala (to settle with later),
// appoints the shop to take toman by کارتخوان, transfer and cash, and sets 30
// USDT of its own hawala aside there. The shop accepts the کارتخوان risks. The
// customer buys three times: cash (scans the shop's code), کارتخوان (shows
// their own code; the shop scans it; slip number), transfer (screenshot, "I
// paid"); each time the shop holds the hawala, says Toman received, and the
// escrow pays the customer. A fourth transfer from another name is sent back
// and the customer lets the hawala go. Both sides sign; B asks for the toman
// back; the shop sends part of it with a receipt (B confirms) and pays the rest
// with hawala at the mid rate (read on chain); the debt is settled. B takes
// back the hawala still set aside. Every new screen is shot at 360px in en and
// fa, and member/shop pages are swept for addresses.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// The qa maintainer (deploy-v1.sh: anvil #2, a PUBLIC dev key) names the desks, as /admin does.
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-toman-flow2.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-toman-flow2";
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
  "function floatOf(address,address,uint256) view returns (uint256)",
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

// A second, different receipt: one receipt proves one payment, across every flow.
const RECEIPT2 = `${OUT}/receipt-2.png`;
{
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const w = 96, h = 64, ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rows.set([40 + x, 120, 200 - y], y * (w * 3 + 1) + 1 + x * 3);
  writeFileSync(RECEIPT2, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]));
}

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
const SHOT_FA = "۸۸۷۶۵۴۳۲۱";
// The stack may still be starting: wait until the indexer answers through the proxy.
await until(async () => (await fetch(`${BASE}/_indexer/sarrafs/certified`)).ok, "the indexer is up", 120_000);
try {
  step("setup: sarraf B deposits, is certified and publishes rates (buys 290,000, sells 292,000)");
  const B = await deskUp(browser, "deskB");
  console.log("  " + sh("warp.sh", "twab"));
  await certify(B, "Sarafi Golestan", 290_000, 292_000);
  const own = BigInt(B.addr);

  step("setup: a customer and a shop join B; B checks the customer's name, gives the shop 20 USDT");
  const stamp = Date.now().toString(36).slice(-5);
  const { page: cust, addr: custAddr } = await member(browser, B, "customer", `sara-${stamp}`);
  const { page: shop, addr: shopAddr } = await member(browser, B, "shop", `corner-${stamp}`);
  await B.desk.goto(`${BASE}/desk/names`);
  await B.desk.getByTestId("names-who").fill(custAddr);
  await B.desk.getByTestId("names-name").fill("Sara Karimi");
  await B.desk.getByTestId("names-check").click();
  await B.desk.locator("[data-testid=names-status][data-checked='1']").waitFor();
  await B.desk.goto(`${BASE}/desk/counter`);
  await B.desk.getByPlaceholder("@handle / 0x…").fill(shopAddr);
  await B.desk.getByPlaceholder("0.00").fill("20");
  await B.desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [shopAddr])) >= 20_000_000n, "issue to the shop");
  ok(`customer ${custAddr} · shop ${shopAddr} (20 USDT), both B's members`);

  step("1. B appoints the shop (کارتخوان, transfer, cash); the shop adds an account, opens and accepts the کارتخوان risks");
  await B.desk.goto(`${BASE}/desk/representatives`);
  await B.desk.getByTestId("reps-appoint-who").fill(shopAddr);
  await B.desk.getByTestId("reps-kind").selectOption("shop");
  await B.desk.getByTestId("reps-ceiling").fill("100000000");
  await B.desk.getByTestId("reps-working").fill("1000000");
  await B.desk.getByTestId("reps-pays-card").check();
  await B.desk.getByTestId("reps-pays-pol").check();
  for (const w of ["pos", "transfer", "cash"]) await B.desk.getByTestId(`reps-receives-${w}`).check();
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
  await shop.locator("[data-testid=rep-pos][data-accepted='0']").waitFor();
  await shot(shop, "rep-pos-risks", "[data-testid=rep-pos]");
  await shop.getByTestId("rep-pos-accept").click();
  await shop.locator("[data-testid=rep-pos][data-accepted='1']").waitFor();
  const code = await shop.getByTestId("rep-qr").getAttribute("data-code");
  if (!code) throw new Error("no QR code");
  ok("appointed, open, کارتخوان risks accepted (signed)");

  step("2. B sets 30 USDT of its own hawala aside at the shop");
  await go(B.desk, "/desk/representatives");
  await repRow.getByTestId("reps-float-add").fill("30");
  await repRow.getByTestId("reps-float-add-go").click();
  await until(async () => (await read(DEP.tomanEscrow, "floatOf", [B.addr, shopAddr, own])) === 30_000_000n, "30 USDT float on chain");
  await until(async () => (await repRow.getByTestId("reps-float-usdt").getAttribute("data-usdt")) === "30000000", "the desk shows 30 USDT set aside");
  await shot(B.desk, "desk-float", "[data-testid=reps-float]", false);
  ok("escrow floatOf(B, shop, B's tranche) = 30 USDT");

  const purchase = (st) => cust.locator(`[data-testid=purchase][data-state=${st}]`);
  const hawala = () => read(DEP.iouToken, "totalBalanceOf", [custAddr]);

  step("3. cash: the customer scans the shop's code, buys 5 USDT for 1,460,000 toman; the shop holds, takes the cash, confirms");
  await go(cust, "/buy-toman");
  await cust.getByTestId("buy-amount").waitFor();
  await shot(cust, "customer-buy-start", "[data-testid=buy-amount]");
  await cust.getByTestId("buy-code").fill(`${BASE}/sell-toman?rep=${code}`);
  await cust.getByTestId("buy-code-go").click();
  const terms = cust.locator(`[data-testid=buy-terms][data-rep-handle="corner-${stamp}"]`);
  await terms.waitFor();
  await terms.getByText(/292,000/).first().waitFor();
  await cust.getByTestId("buy-way-cash").click();
  await cust.getByTestId("buy-amount").fill("5");
  await cust.getByTestId("buy-toman").getByText("1,460,000").waitFor();
  await shot(cust, "customer-buy-terms", "[data-testid=buy-terms]");
  let before = await hawala();
  await cust.getByTestId("buy-request").click();
  await purchase("requested").waitFor();
  await shot(cust, "customer-purchase-requested", "[data-testid=purchase]");
  await go(shop, "/representative");
  const req = shop.locator("[data-testid=rep-buy-request][data-state=requested]").first();
  await req.getByText("Sara Karimi").first().waitFor();
  await shot(shop, "rep-buy-request", "[data-testid=rep-buy-request]");
  await req.getByTestId("rep-hold").click();
  await purchase("held").waitFor({ timeout: 120_000 });
  await cust.getByTestId("purchase-countdown").waitFor();
  await shot(cust, "customer-purchase-held-cash", "[data-testid=purchase]");
  const rcv = shop.locator("[data-testid=rep-receive][data-way=cash]").first();
  await rcv.waitFor();
  await rcv.getByTestId("rep-receive-name").getByText("Sara Karimi").waitFor();
  await shot(shop, "rep-toman-received-cash", "[data-testid=rep-receive]");
  await rcv.getByTestId("rep-received").click();
  await purchase("done").waitFor({ timeout: 120_000 });
  await until(async () => (await hawala()) - before === 5_000_000n, "the customer got 5 USDT");
  await shot(cust, "customer-purchase-done", "[data-testid=purchase]");
  ok("cash: +5 USDT of B's hawala to the customer");

  step("4. کارتخوان: the customer shows their own code; the shop scans it, holds; slip number; done");
  await go(cust, "/buy-toman");
  await cust.getByTestId("buy-way-pos").click();
  await cust.getByTestId("buy-amount").fill("3");
  await cust.getByTestId("buy-toman").getByText("876,000").waitFor();
  before = await hawala();
  await cust.getByTestId("buy-show-code").click();
  const pickup = cust.getByTestId("purchase-pickup");
  await pickup.waitFor();
  await shot(cust, "customer-purchase-my-code", "[data-testid=purchase-pickup]");
  const pcode = await pickup.getAttribute("data-code");
  await go(shop, "/representative");
  await shop.getByTestId("rep-customer-code").fill(`${BASE}/buy-toman?buy=${pcode}`);
  await shop.getByTestId("rep-customer-code-go").click();
  const req2 = shop.locator("[data-testid=rep-buy-request][data-state=requested]").first();
  await req2.getByText("876,000").first().waitFor();
  await req2.getByTestId("rep-hold").click();
  await purchase("held").waitFor({ timeout: 120_000 });
  await shot(cust, "customer-purchase-held-pos", "[data-testid=purchase]");
  const rcv2 = shop.locator("[data-testid=rep-receive][data-way=pos]").first();
  await rcv2.waitFor();
  await rcv2.getByTestId("rep-name-matches").check();
  await rcv2.getByTestId("rep-slip-code").fill("۵۵۴۴۳۳۲۲");
  await shot(shop, "rep-toman-received-pos", "[data-testid=rep-receive]");
  await rcv2.getByTestId("rep-received").click();
  await purchase("done").waitFor({ timeout: 120_000 });
  await until(async () => (await hawala()) - before === 3_000_000n, "the customer got 3 USDT");
  ok("کارتخوان: +3 USDT; slip number recorded");

  step("5. transfer: the customer pays by card, adds the screenshot, taps I paid; the shop sees it, ticks the name, confirms");
  await go(cust, `/buy-toman?rep=${code}`);
  await cust.getByTestId("buy-way-transfer").click();
  await cust.getByTestId("buy-transfer-by").selectOption("card");
  await cust.getByTestId("buy-amount").fill("4");
  await cust.getByTestId("buy-toman").getByText("1,168,000").waitFor();
  before = await hawala();
  await cust.getByTestId("buy-request").click();
  await purchase("requested").waitFor();
  await go(shop, "/representative");
  await shop.locator("[data-testid=rep-buy-request][data-state=requested]").first().getByTestId("rep-hold").click();
  await purchase("held").waitFor({ timeout: 120_000 });
  await cust.getByTestId("purchase-receipt-file").setInputFiles(RECEIPT);
  await cust.getByTestId("purchase-receipt-code").fill(SHOT_FA);
  await shot(cust, "customer-purchase-held-transfer", "[data-testid=purchase]");
  await cust.getByTestId("purchase-paid").click();
  await purchase("sent").waitFor({ timeout: 120_000 });
  await shot(cust, "customer-purchase-sent", "[data-testid=purchase]");
  const rcv3 = shop.locator("[data-testid=rep-receive][data-way=transfer][data-state=sent]").first();
  await rcv3.waitFor();
  await rcv3.getByTestId("rep-customer-receipt").getByText("887654321").first().waitFor();
  await rcv3.locator("img").first().waitFor();
  await shot(shop, "rep-toman-received-transfer", "[data-testid=rep-receive]");
  await rcv3.getByTestId("rep-name-matches").check();
  await rcv3.getByTestId("rep-received").click();
  await purchase("done").waitFor({ timeout: 120_000 });
  await until(async () => (await hawala()) - before === 4_000_000n, "the customer got 4 USDT");
  ok("transfer: +4 USDT; the customer's receipt reached the shop");

  step("6. a transfer from another name: the shop sends it back with its کد پیگیری; the customer lets the hawala go");
  await go(cust, `/buy-toman?rep=${code}`);
  await cust.getByTestId("buy-way-transfer").click();
  await cust.getByTestId("buy-amount").fill("1");
  await cust.getByTestId("buy-request").click();
  await purchase("requested").waitFor();
  await go(shop, "/representative");
  await shop.locator("[data-testid=rep-buy-request][data-state=requested]").first().getByTestId("rep-hold").click();
  await purchase("held").waitFor({ timeout: 120_000 });
  const rcv4 = shop.locator("[data-testid=rep-receive][data-way=transfer]").first();
  await rcv4.getByTestId("rep-other-name").click();
  await rcv4.getByTestId("rep-back-code").fill("66778899");
  await rcv4.getByTestId("rep-back-file").setInputFiles({ name: "return.png", mimeType: "image/png", buffer: Buffer.concat([readFileSync(RECEIPT), Buffer.from("return")]) }); // a picture of its own: each receipt serves once
  await shot(shop, "rep-send-back", "[data-testid=rep-receive]");
  await rcv4.getByTestId("rep-sent-back").click();
  await cust.getByText(/sent your transfer back/).waitFor();
  await shot(cust, "customer-purchase-sent-back", "[data-testid=purchase]");
  await cust.getByTestId("purchase-give-back").click();
  await purchase("returned").waitFor({ timeout: 120_000 });
  if ((await read(DEP.tomanEscrow, "floatOf", [B.addr, shopAddr, own])) !== 18_000_000n) throw new Error("the float should be 30 − 12 = 18 USDT");
  ok("sent back; the hawala went back to the float (18 USDT left)");

  step("7. no one signs a purchase: the representative's confirm on chain is its word; the shop and B see the same toman held");
  await go(B.desk, "/desk/representatives");
  await until(async () => Number(await tomanOf(repRow.getByTestId("reps-held"))) > 3_000_000, "B sees the purchases counted");
  if ((await repRow.locator("[data-testid=reps-entry]").count()) !== 0) problems.push("purchase entries wait for a signature");
  const held = await tomanOf(repRow.getByTestId("reps-held"));
  await shop.reload();
  await until(async () => (await tomanOf(shop.getByTestId("rep-held"))) === held, `the shop sees ${held}`);
  // 1,460,000 + 876,000 + 1,168,000 in; 0.1% commission on each; the کارتخوان fee.
  if (!(Number(held) > 3_490_000 && Number(held) < 3_504_000)) throw new Error(`held ${held}`);
  await shot(shop, "rep-balance-after-buys", "[data-testid=rep-balance]");
  ok(`held ${held} toman on both sides`);

  step("8. B asks for the toman back; the shop sends part with a receipt (B confirms) and buys the rest with hawala");
  await repRow.getByTestId("reps-settle-ask").click();
  await repRow.getByTestId("reps-settle-asked").waitFor();
  const asked = BigInt(await tomanOf(repRow.getByTestId("reps-settle-asked")));
  await shot(B.desk, "desk-settle-asked", "[data-testid=reps-float]", false);
  await go(shop, "/representative");
  await shop.getByTestId("settle-asked").waitFor();
  await shot(shop, "rep-settle-asked", "[data-testid=settle]");
  const part = 1_000_000n;
  await shop.getByTestId("settle-amount").fill(String(part));
  await shop.getByTestId("settle-receipt-file").setInputFiles(RECEIPT2);
  await shop.getByTestId("settle-receipt-code").fill("12121212");
  await shop.getByTestId("settle-send-go").click();
  await shop.locator("[data-testid=handover-out][data-state=sent]").first().waitFor();
  await shop.getByTestId("rep-sign").click();
  await until(async () => (await shop.locator("[data-testid=rep-entry][data-signed-rep='0']").count()) === 0, "the shop signed the handover");
  await go(B.desk, "/desk/representatives");
  const hin = repRow.locator("[data-testid=handover-in][data-state=sent]").first();
  await hin.getByText("12121212").first().waitFor();
  await shot(B.desk, "desk-handover-to-confirm", "[data-testid=handover-in]", false);
  await hin.getByTestId("handover-confirm").click();
  await repRow.getByTestId("reps-sign").click();
  await until(async () => BigInt(await tomanOf(repRow.getByTestId("reps-settle-confirmed"))) === part, "B confirmed 1,000,000");
  const rest = asked - part;
  const shopHawala = await read(DEP.iouToken, "totalBalanceOf", [shopAddr]);
  await go(shop, "/representative");
  await shop.getByTestId("settle-hawala-amount").fill(String(rest));
  await shop.getByTestId("settle-hawala-quote").click();
  await shop.getByTestId("settle-hawala-terms").getByText(/291,000/).first().waitFor();
  await shot(shop, "rep-settle-hawala-quote", "[data-testid=settle-hawala]");
  await shop.getByTestId("settle-hawala-pay").click();
  let paid = 0n;
  await until(async () => (paid = shopHawala - (await read(DEP.iouToken, "totalBalanceOf", [shopAddr]))) > 0n, "the shop sent hawala", 120_000);
  // The hawala entry counts once the shop signs it (the chain read is the other side).
  await until(async () => {
    if ((await shop.locator("[data-testid=settle][data-state=done]").count()) === 1) return true;
    const sign = shop.getByTestId("rep-sign");
    if (await sign.isEnabled().catch(() => false)) await sign.click();
    return false;
  }, "settled", 180_000);
  await shot(shop, "rep-settled", "[data-testid=settle]");
  ok(`asked ${asked}; 1,000,000 by toman (confirmed by B), ${rest} by ${Number(paid) / 1e6} USDT of hawala read on chain; settled`);

  step("9. B takes back hawala still set aside");
  await go(B.desk, "/desk/representatives");
  await until(async () => (await repRow.locator("[data-testid=reps-settle][data-state=done]").count()) === 1, "the desk shows settled");
  await repRow.getByTestId("reps-float-take").fill("8");
  await repRow.getByTestId("reps-float-take-go").click();
  await until(async () => (await read(DEP.tomanEscrow, "floatOf", [B.addr, shopAddr, own])) === 10_000_000n, "10 USDT left set aside");
  await until(async () => (await repRow.getByTestId("reps-float-usdt").getAttribute("data-usdt")) === "10000000" && (await B.desk.getByText(/Waiting for your approval|منتظر تأیید|در حال تأیید|Confirming/).count()) === 0, "the desk shows 10 USDT, done");
  await shot(B.desk, "desk-float-after", "[data-testid=reps-float]", false);
  ok("withdrawFloat 8 USDT: 10 USDT still set aside");

  step("10. the customer's list and home");
  await go(cust, "/buy-toman");
  await shot(cust, "customer-buy-list", "[data-testid=buy-amount]");
  await go(cust, "/");
  await cust.getByTestId("home-buy-toman").waitFor();
  await shot(cust, "customer-home", "[data-testid=home-buy-toman]");
  await go(shop, "/representative");
  await shot(shop, "rep-section-full", "[data-testid=rep-pos]");
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nTOMAN FLOW 2 E2E FAILED");
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nTOMAN FLOW 2 E2E OK");
