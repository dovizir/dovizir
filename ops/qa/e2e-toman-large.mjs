#!/usr/bin/env node
// e2e-toman-large.mjs — toman flows 3 and 4 (large orders with splitting)
// through the UI with virtual passkeys, on a LOCAL anvil stack (31337) of
// your own (never the live qa ports), set up as for e2e-toman-flow2.mjs:
//
//   export QA_HOME=<dir> ANVIL_PORT=… GUARD_PORT=… INDEXER_PORT=… BUNDLER_PORT=… WEB_PORT=… PUBLIC_ORIGIN=http://localhost:$WEB_PORT
//   ops/qa/deploy-v1.sh --fresh && ops/qa/publish-spa.sh   (TOMAN_KEEPER_KEY in $QA_HOME/secrets.env)
//   a caddy serving $QA_WWW with /_rpc, /_indexer and /_bundler on $WEB_PORT (e2e-origin.Caddyfile)
//   OUT=<dir> node ops/qa/e2e-toman-large.mjs $PUBLIC_ORIGIN
//
// Sarraf B is certified; the rates page warns when buy and sell are too close.
// A customer and four shops join B; B checks the customer's name and gives it
// 10,000 USDT of hawala. The customer asks to sell all of it (2,900,000,000
// toman, paid into a شبا). Before the shops hold any toman the desk shows the
// shortfall and gives no firm price. The shops record B's toman (1,000,000,000
// each, business accounts); now the suggested split is within every bank
// limit; B gives the firm price; the customer accepts and the hawala goes into
// the escrow. One shop declines its part: B gives it to the fourth shop. One
// shop accepts but cannot pay: its part goes back to the customer. The others
// pay (screenshot + کد پیگیری each), the second a day and a half after the
// first. The customer stays silent: after 3 days the first part counts as
// received, but the second keeps the hawala in the escrow, so "Not received"
// still opens a dispute. The customer then finds the toman after all and says
// so, and confirms the others ("n of m parts sent"); the escrow pays B the paid
// parts and the customer gets the rest back. Flow 4: the customer buys 2,000
// USDT, paying from two of its accounts into two shops' stored accounts
// (numbers released only to it); B puts its own hawala in; the customer pays
// each part with a screenshot. B sees on its desk until when its shops can
// answer, and as the end comes near says of one part that the toman did not
// arrive; that shop confirms that it did. The other checks the name and
// confirms; the escrow pays the customer. Every new screen is shot at 360px in
// en and fa; member/shop pages are swept for addresses.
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
if (!BASE) throw new Error("usage: e2e-toman-large.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-toman-large";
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
  "function hasRecoveryWords(address) view returns (bool)",
]);
const disputedEvent = parseAbi(["event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, uint64 drawBlock)"]);
/** Who opened this part's dispute, as the escrow recorded it. */
async function disputedBy(dealId, partId) {
  const logs = await pub.getLogs({ address: DEP.tomanEscrow, events: disputedEvent, args: { id: BigInt(dealId) }, fromBlock: 0n });
  return logs.find((l) => Number(l.args.partId) === partId)?.args.by.toLowerCase();
}
/** In a dispute of its own: the receiver says the toman arrived after all. The part closes with the deal's last open part. */
async function arrivedAfterAll(page) {
  await page.locator("[data-testid=dispute-give-way][data-kind=confirm]").waitFor();
  await page.getByTestId("give-way-sure").check();
  await page.getByTestId("give-way-go").click();
  await page.locator("[data-testid=dispute]:is([data-state=confirmed],[data-state=closed])").waitFor({ timeout: 180_000 });
}
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const sh = (s, ...a) => execFileSync(`${QA}${s}`, a, { encoding: "utf8" }).trim();
const mine = () => execFileSync("cast", ["rpc", "evm_mine", "--rpc-url", RPC], { encoding: "utf8" });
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
async function publishRates(d, buy, sell) {
  await d.desk.goto(`${BASE}/desk/rates`);
  await d.desk.getByLabel(/Buy rate \(Toman/).fill(String(buy));
  await d.desk.getByLabel(/Sell rate \(Toman/).fill(String(sell));
  await d.desk.getByRole("button", { name: "Sign & publish" }).click();
  await d.desk.getByText(/Published/).first().waitFor();
}
async function certify(d, name, buy, sell) {
  await nameDesk(d.addr, name);
  await d.desk.goto(`${BASE}/desk`);
  sh("approve-business.sh", d.addr); // the business check, done by hand in real life
  await d.desk.getByRole("button", { name: "Evaluate" }).click();
  await d.desk.getByText("Certified", { exact: true }).first().waitFor();
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${d.addr}`)).json()).certifiedOnChain === true, `${name} indexed certification`);
  await publishRates(d, buy, sell);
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

const SHEBA = "IR820540102680020817909002"; // Parsian (054), a valid check
const CARD2 = luhnCard("610433123456789");
/** A valid شبا for a bank code (mod-97 check digits). */
function shebaFor(bank, rest) {
  const bban = `${bank}${rest}`.slice(0, 22).padEnd(22, "0");
  const check = String(98n - (BigInt(`${bban}182700`) % 97n)).padStart(2, "0");
  return `IR${check}${bban}`;
}
/** A distinct receipt image per payment: one receipt proves one payment, in every flow. */
let receipts = 0;
function receiptFile() {
  const f = `${OUT}/receipt-${++receipts}.png`;
  writeFileSync(f, Buffer.concat([readFileSync(RECEIPT2), Buffer.from(`#${receipts}-${Date.now()}`)]));
  return f;
}

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
await until(async () => (await fetch(`${BASE}/_indexer/sarrafs/certified`)).ok, "the indexer is up", 120_000);
try {
  step("setup: sarraf B deposits, is certified and publishes rates (buys 290,000, sells 292,000)");
  const B = await deskUp(browser, "deskB");
  console.log("  " + sh("warp.sh", "twab"));
  await certify(B, "Sarafi Golestan", 290_000, 292_000);

  step("1. the rates page warns when buy and sell are under ~0.6% apart, and holds back publishing");
  await go(B.desk, "/desk/rates");
  await B.desk.getByLabel(/Buy rate \(Toman/).fill("290000");
  await B.desk.getByLabel(/Sell rate \(Toman/).fill("291000");
  await B.desk.getByTestId("rate-cost-warning").waitFor();
  if (!(await B.desk.getByTestId("rate-publish").isDisabled())) problems.push("publish is not held back by the cost warning");
  await shot(B.desk, "desk-rates-cost-warning", "[data-testid=rate-cost-warning]", false);
  await B.desk.getByLabel(/Sell rate \(Toman/).fill("292000");
  await B.desk.getByTestId("rate-cost-warning").waitFor({ state: "detached" });
  ok("0.34% apart: warned and held; 0.69%: no warning");

  step("setup: a customer and four shops join B; B checks the customer's name and gives it 10,000 USDT");
  const stamp = Date.now().toString(36).slice(-5);
  const { page: cust, addr: custAddr } = await member(browser, B, "customer", `sara-${stamp}`);
  const shops = [];
  for (const i of [1, 2, 3, 4]) shops.push({ i, ...(await member(browser, B, `shop${i}`, `shop${i}-${stamp}`)), handle: `shop${i}-${stamp}` });
  await B.desk.goto(`${BASE}/desk/names`);
  await B.desk.getByTestId("names-who").fill(custAddr);
  await B.desk.getByTestId("names-name").fill("Sara Karimi");
  await B.desk.getByTestId("names-check").click();
  await B.desk.locator("[data-testid=names-status][data-checked='1']").waitFor();
  // Above the no-words limit a member must have its recovery words first.
  await cust.goto(`${BASE}/recovery`);
  await cust.getByTestId("method-words").getByRole("button", { name: "Write down my 12 words" }).click();
  {
    const dialog = cust.getByTestId("words-setup");
    await dialog.waitFor();
    const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
    await dialog.getByRole("button", { name: "I wrote them down" }).click();
    for (const input of await dialog.locator("[data-testid^=word-check-]").all()) await input.fill(words[Number((await input.getAttribute("data-testid")).split("-").pop()) - 1]);
    await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
    await dialog.waitFor({ state: "detached", timeout: 120_000 });
  }
  await until(() => read(DEP.recoveryModule, "hasRecoveryWords", [custAddr]), "the customer's words on chain");
  await B.desk.goto(`${BASE}/desk/counter`);
  await B.desk.getByPlaceholder("@handle / 0x…").fill(custAddr);
  await B.desk.getByPlaceholder("0.00").fill("10000");
  await B.desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [custAddr])) >= 10_000_000_000n, "issue to the customer");
  ok(`customer ${custAddr} holds 10,000 USDT of B's hawala`);

  step("2. B appoints the four shops (every way of paying, transfers in); each adds a business account with its card and شبا");
  await B.desk.goto(`${BASE}/desk/representatives`);
  for (const s of shops) {
    await B.desk.getByTestId("reps-appoint-who").fill(s.addr);
    await B.desk.getByTestId("reps-kind").selectOption("shop");
    await B.desk.getByTestId("reps-ceiling").fill("3000000000");
    await B.desk.getByTestId("reps-working").fill("10000000");
    for (const p of ["card", "pol", "paya", "satna"]) await B.desk.getByTestId(`reps-pays-${p}`).check();
    await B.desk.getByTestId("reps-receives-transfer").check();
    await B.desk.getByTestId("reps-appoint").click();
    s.row = B.desk.locator(`[data-testid=reps-row][data-rep="${s.addr.toLowerCase()}"]`);
    await s.row.waitFor();
  }
  const banks = ["012", "018", "017", "056"];
  for (const s of shops) {
    await go(s.page, "/representative");
    await s.page.getByTestId("rep-accounts").waitFor();
    await s.page.getByTestId("rep-account-add").click().catch(() => {});
    await s.page.getByTestId("rep-account-bank").selectOption({ index: s.i });
    await s.page.getByTestId("rep-account-kind").selectOption("business");
    await s.page.getByTestId("rep-account-pays").check();
    await s.page.getByTestId("rep-account-receives").check();
    await s.page.getByTestId("rep-account-card").fill(luhnCard(`60379912345${s.i}000`));
    await s.page.getByTestId("rep-account-sheba").fill(shebaFor(banks[s.i - 1], `00000000000${s.i}0000000`));
    await s.page.getByTestId("rep-account-holder").fill(`Shop ${s.i} Co`);
    if (s.i === 1) await shot(s.page, "rep-account-numbers", "[data-testid=rep-account-holder]");
    await s.page.getByTestId("rep-account-save").click();
    await s.page.getByTestId("rep-account-row").first().waitFor();
    const open = s.page.getByTestId("rep-open");
    if ((await open.getAttribute("data-open")) !== "1") await open.click();
    await s.page.locator("[data-testid=rep-open][data-open='1']").waitFor();
  }
  ok("four shops, each with a business account whose card and شبا are kept encrypted");

  step("3. the customer saves its شبا and asks to sell 10,000 USDT");
  await go(cust, "/my-cards");
  await cust.getByTestId("card-add").click().catch(() => {});
  await cust.getByTestId("card-number").fill(CARD);
  await cust.getByTestId("card-holder").fill("Sara Karimi");
  await cust.getByTestId("card-sheba").fill(SHEBA);
  await cust.getByTestId("card-nickname").fill("Parsian").catch(() => {});
  await cust.getByTestId("card-save").click();
  await cust.getByTestId("card-row").first().waitFor();
  await go(cust, "/");
  await cust.getByTestId("home-large-toman").click();
  await cust.getByTestId("large-terms").waitFor();
  await cust.getByTestId("large-amount").fill("10000");
  await shot(cust, "customer-large-start", "[data-testid=large-terms]");
  await cust.getByTestId("large-request").click();
  await cust.locator("[data-testid=order][data-state=asking]").waitFor();
  const orderId = new URL(cust.url()).searchParams.get("order");
  await shot(cust, "customer-large-asking", "[data-testid=order]");
  ok(`order ${orderId} asking`);

  step("4. the desk: before the shops hold toman, the shortfall shows and no firm price can be given");
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(orderId)}`);
  await B.desk.getByTestId("desk-days").selectOption("5");
  await B.desk.getByTestId("desk-shortfall").waitFor();
  const missing = await B.desk.getByTestId("desk-shortfall").getAttribute("data-toman");
  if (missing !== "2900000000") problems.push(`shortfall ${missing}, want all 2,900,000,000`);
  if (!(await B.desk.getByTestId("desk-quote").isDisabled())) problems.push("a firm price can be given with a shortfall");
  await shot(B.desk, "desk-large-shortfall", "[data-testid=desk-shortfall]", false);
  ok("shortfall 2,900,000,000 toman: no firm price");

  step("5. each shop records 1,000,000,000 toman of B's; both sides sign");
  for (const s of shops) {
    await go(s.page, "/representative");
    await s.page.getByTestId("rep-from-sarraf-amount").fill("1000000000");
    const accSel = s.page.getByTestId("rep-from-sarraf-account");
    if (await accSel.evaluate((e) => e.tagName === "SELECT")) await accSel.selectOption({ index: 0 }).catch(() => {});
    await s.page.getByTestId("rep-from-sarraf-save").click();
    await s.page.getByTestId("rep-entry").first().waitFor();
    await s.page.getByTestId("rep-sign").click();
    await s.page.locator("[data-testid=rep-entry][data-signed-rep='1']").first().waitFor();
  }
  await go(B.desk, "/desk/representatives");
  for (const s of shops) {
    await s.row.getByTestId("reps-sign").click();
    await until(async () => (await tomanOf(s.row.getByTestId("reps-held"))) === "1000000000", `B sees shop${s.i} hold 1,000,000,000`);
  }
  ok("4,000,000,000 toman held, signed by both");

  step("6. the suggested split: within every bank limit, nothing missing; B gives the firm price");
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(orderId)}`);
  await B.desk.getByTestId("desk-days").selectOption("5");
  await until(async () => (await B.desk.getByTestId("desk-shortfall").count()) === 0 && (await B.desk.getByTestId("desk-plan-part").count()) > 0, "the plan without a shortfall");
  const planN = await B.desk.getByTestId("desk-plan-part").count();
  if (planN > 12) problems.push(`${planN} parts`);
  await shot(B.desk, "desk-large-plan", "[data-testid=desk-plan-parts]", false);
  await B.desk.getByTestId("desk-quote").click();
  await B.desk.locator("[data-testid=desk-order][data-state=quoted]").waitFor();
  ok(`firm price: ${planN} parts`);

  step("7. the customer sees the firm price and finish time, accepts: the hawala goes into the escrow");
  await go(cust, `/large-toman?order=${encodeURIComponent(orderId)}`);
  await cust.locator("[data-testid=order][data-state=quoted]").waitFor();
  await shot(cust, "customer-large-quoted", "[data-testid=order-finish]");
  const before = await read(DEP.iouToken, "totalBalanceOf", [custAddr]);
  await cust.getByTestId("order-accept").click();
  await cust.locator("[data-testid=order][data-state=funded]").waitFor({ timeout: 180_000 });
  const after = await read(DEP.iouToken, "totalBalanceOf", [custAddr]);
  if (before - after !== 10_000_000_000n) problems.push(`escrow took ${before - after}`);
  await shot(cust, "customer-large-funded", "[data-testid=order-progress]");
  ok("10,000 USDT in the escrow");

  // Who got which part (the desk shows each part's representative by handle).
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(orderId)}`);
  await B.desk.locator("[data-testid=desk-order][data-state=funded]").waitFor();
  const parts = await B.desk.locator("[data-testid=order-part]").evaluateAll((els) => els.map((e) => ({ idx: Number(e.dataset.idx), handle: e.dataset.handle, toman: e.dataset.toman })));
  for (const p of parts) p.toman = BigInt(p.toman);
  console.log("  parts:", parts.map((p) => `${p.idx}:${p.handle}:${p.toman}`).join(" "));
  const shopOf = (h) => shops.find((s) => s.handle === h);
  const used = new Set(parts.map((p) => p.handle));
  const free = shops.find((s) => !used.has(s.handle));
  if (!free) throw new Error("every shop has a part: no one to give a declined part to");
  const sorted = [...parts].sort((a, b) => (a.toman < b.toman ? -1 : 1));
  const declined = sorted[0];
  const failing = sorted[sorted.length - 1];
  const paying = parts.filter((p) => p.idx !== declined.idx && p.idx !== failing.idx);

  step("8. a shop sees its part (30 minutes to answer) and declines it; B gives it to the shop with room");
  const dShop = shopOf(declined.handle);
  await go(dShop.page, "/representative");
  await dShop.page.getByTestId("rep-orders").waitFor();
  await shot(dShop.page, "rep-large-offered", "[data-testid=rep-orders]");
  await dShop.page.getByTestId("part-decline").click();
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(orderId)}`);
  await B.desk.getByTestId("desk-reassign").waitFor();
  await shot(B.desk, "desk-large-declined", "[data-testid=desk-reassign]", false);
  await B.desk.getByTestId("desk-reassign-ask").click();
  await B.desk.getByTestId("desk-reassign-send").click();
  await until(async () => (await B.desk.getByTestId("desk-reassign").count()) === 0 && (await B.desk.locator(`[data-testid=order-part][data-handle="${free.handle}"]`).count()) > 0, "the part moved on chain", 180_000);
  await shot(B.desk, "desk-large-follow", "[data-testid=order-progress]", false);
  ok(`part ${declined.idx} declined by ${declined.handle}, given to ${free.handle}`);

  step("9. every shop accepts; one cannot pay (its part goes back to the customer); the others pay with a receipt each");
  const payers = [...paying.map((p) => shopOf(p.handle)), free];
  const fShop = shopOf(failing.handle);
  await go(fShop.page, "/representative");
  await fShop.page.getByTestId("part-accept").click();
  await fShop.page.getByTestId("part-cannot-pay").click();
  await until(async () => (await fShop.page.locator("[data-testid=order-part][data-state=returned]").count()) === 1, "the failing part given back", 180_000);
  for (const s of payers) {
    await go(s.page, "/representative");
    await s.page.getByTestId("part-accept").first().click();
    await s.page.getByTestId("part-pay-number").first().waitFor();
  }
  let k = 0;
  for (const s of payers) {
    if (k === 1) console.log("  " + sh("warp.sh", "36h"));
    await go(s.page, "/representative");
    await s.page.getByTestId("part-pay-number").first().waitFor();
    const shown = await s.page.getByTestId("part-pay-number").first().textContent();
    if (!shown.includes(SHEBA)) problems.push(`${s.handle} sees ${shown}, not the customer's شبا`);
    if (k === 0) await shot(s.page, "rep-large-pay", "[data-testid=part-pay]");
    await s.page.getByTestId("part-receipt-file").first().setInputFiles(receiptFile());
    await s.page.getByTestId("part-receipt-code").first().fill(`77${k}12345`);
    await s.page.getByTestId("part-mark-sent").first().click();
    await s.page.locator("[data-testid=order-part][data-state=sent]").first().waitFor({ timeout: 180_000 });
    k++;
  }
  ok(`${payers.length} parts sent, ${failing.handle}'s given back`);

  step("10. the customer sees n of m parts sent, confirms each: the escrow pays B the paid parts, the customer gets the rest back");
  await go(cust, `/large-toman?order=${encodeURIComponent(orderId)}`);
  await until(async () => Number(await cust.getByTestId("order-progress").getAttribute("data-sent")) === payers.length, "the customer sees the parts sent");
  await shot(cust, "customer-large-parts-sent", "[data-testid=order-progress]");
  const bBefore = await read(DEP.iouToken, "balanceOf", [B.addr, BigInt(B.addr)]);

  // The first part's 3 days end while the others still wait: silence counts it, and the hawala stays in the escrow.
  console.log("  " + sh("warp.sh", String(36 * 3600 + 60)));
  const counted = cust.locator("[data-testid=order-part][data-state=counted]");
  await until(async () => { mine(); return (await counted.count()) === 1; }, "one part counted as received by silence", 180_000);
  if ((await read(DEP.iouToken, "balanceOf", [B.addr, BigInt(B.addr)])) !== bBefore) problems.push("hawala left the escrow while parts were still open");
  await shot(cust, "customer-large-counted", "[data-testid=part-counted]");
  const late = { deal: await counted.getByTestId("problem-link").getAttribute("data-deal"), part: Number(await counted.getAttribute("data-idx")) };
  await counted.getByTestId("not-received").click();
  await until(async () => (await disputedBy(late.deal, late.part)) === custAddr.toLowerCase(), "“Not received” opened a dispute on the counted part", 180_000);
  await go(cust, `/toman-dispute?deal=${late.deal}&part=${late.part}`);
  await arrivedAfterAll(cust);
  ok(`part ${late.part}: counted by silence, disputed by the customer, then confirmed by hand`);
  await go(cust, `/large-toman?order=${encodeURIComponent(orderId)}`);
  await until(async () => Number(await cust.getByTestId("order-progress").getAttribute("data-confirmed")) === 1, "one part done");
  for (let i = 1; i < payers.length; i++) {
    await cust.getByTestId("part-confirm-go").first().click();
    await until(async () => Number(await cust.getByTestId("order-progress").getAttribute("data-confirmed")) === i + 1, `confirmed ${i + 1}`, 180_000);
  }
  await cust.locator("[data-testid=order][data-state=done]").waitFor({ timeout: 180_000 });
  await shot(cust, "customer-large-done", "[data-testid=order]");
  const custNow = await read(DEP.iouToken, "totalBalanceOf", [custAddr]);
  const bNow = await read(DEP.iouToken, "balanceOf", [B.addr, BigInt(B.addr)]);
  const toB = bNow - bBefore;
  const toCust = custNow - after;
  if (toB + toCust !== 10_000_000_000n) problems.push(`divided ${toB} + ${toCust} ≠ 10,000 USDT`);
  const wantBack = (10_000_000_000n * failing.toman) / 2_900_000_000n;
  if (toCust < wantBack - 2n || toCust > wantBack + 2n) problems.push(`customer got back ${toCust}, want ≈${wantBack}`);
  ok(`divided: ${toB} to B, ${toCust} back to the customer`);

  step("10b. the shops that paid and B co-sign the payments: their toman is down, so they can take toman in again");
  for (const s of payers) {
    await go(s.page, "/representative");
    await s.page.locator("[data-testid=rep-entry][data-signed-rep='0']").first().waitFor();
    await s.page.getByTestId("rep-sign").click();
    await until(async () => (await s.page.locator("[data-testid=rep-entry][data-signed-rep='0']").count()) === 0, `${s.handle} signed`);
  }
  await go(B.desk, "/desk/representatives");
  for (const s of payers) {
    await s.row.getByTestId("reps-sign").click();
    await until(async () => BigInt((await tomanOf(s.row.getByTestId("reps-held"))) || "0") < 1_000_000_000n, `B sees ${s.handle}'s payment`);
  }
  await shot(payers[0].page, "rep-large-after", "[data-testid=rep-balance]");
  ok("payments co-signed by both sides");

  step("11. flow 4: the customer buys 2,000 USDT, paying from two of its accounts");
  await publishRates(B, 290_000, 292_000); // three days went by on the chain: fresh rates
  await go(cust, "/my-cards");
  await cust.getByTestId("card-add").click().catch(() => {});
  await cust.getByTestId("card-number").fill(CARD2);
  await cust.getByTestId("card-holder").fill("Sara Karimi");
  await cust.getByTestId("card-nickname").fill("Mellat").catch(() => {});
  await cust.getByTestId("card-save").click();
  await until(async () => (await cust.getByTestId("card-row").count()) === 2, "two saved accounts");
  await go(cust, "/large-toman");
  await cust.getByTestId("large-buy").click();
  await cust.getByTestId("large-amount").fill("2000");
  const boxes = cust.getByTestId("large-account");
  for (let i = 0; i < (await boxes.count()); i++) if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  await shot(cust, "customer-large-buy-start", "[data-testid=large-terms]");
  await cust.getByTestId("large-request").click();
  await cust.locator("[data-testid=order][data-direction=buy][data-state=asking]").waitFor();
  const buyId = new URL(cust.url()).searchParams.get("order");
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(buyId)}`);
  await B.desk.getByTestId("desk-days").selectOption("5");
  await until(async () => (await B.desk.getByTestId("desk-shortfall").count()) === 0 && (await B.desk.getByTestId("desk-plan-part").count()) > 0, "the purchase plan");
  await shot(B.desk, "desk-large-buy-plan", "[data-testid=desk-plan-parts]", false);
  await B.desk.getByTestId("desk-quote").click();
  await B.desk.getByTestId("desk-fund").click();
  await B.desk.locator("[data-testid=desk-order][data-state=funded]").waitFor({ timeout: 180_000 });
  ok("B's 2,000 USDT in the escrow");

  step("12. the customer pays each part into the account shown for it, with a receipt each");
  await go(cust, `/large-toman?order=${encodeURIComponent(buyId)}`);
  await cust.locator("[data-testid=order][data-state=funded]").waitFor();
  const buyParts = await cust.locator("[data-testid=order-part]").evaluateAll((els) => els.map((e) => ({ idx: Number(e.dataset.idx), handle: e.dataset.handle })));
  await cust.getByTestId("part-pay-number").first().waitFor();
  await shot(cust, "customer-large-buy-pay", "[data-testid=part-pay]");
  const custHawala = await read(DEP.iouToken, "totalBalanceOf", [custAddr]);
  for (let i = 0; i < buyParts.length; i++) {
    const pay = cust.getByTestId("part-pay").first();
    await pay.getByTestId("part-pay-number").waitFor();
    await pay.getByTestId("part-from-mine").check();
    await pay.getByTestId("part-receipt-file").setInputFiles(receiptFile());
    await pay.getByTestId("part-receipt-code").fill(`88${i}54321`);
    await pay.getByTestId("part-mark-sent").click();
    await until(async () => (await cust.locator("[data-testid=order-part][data-state=sent]").count()) === i + 1, `part ${i + 1} sent`, 180_000);
  }
  ok(`${buyParts.length} parts paid`);

  step("12b. B sees on its desk until when its shops can answer, and says of one part that the toman did not arrive");
  await go(B.desk, `/desk/large-orders?id=${encodeURIComponent(buyId)}`);
  const desk = B.desk.locator("[data-testid=desk-order] [data-testid=silence-note]");
  await until(async () => (await desk.count()) === buyParts.length, "the desk shows each part's time");
  if ((await desk.first().getAttribute("data-says")) !== "ownerRelease") problems.push(`the desk says ${await desk.first().getAttribute("data-says")}`);
  await shot(B.desk, "desk-large-buy-sent", "[data-testid=desk-order] [data-testid=silence-note]", false);
  if (await B.desk.getByTestId("owned-answer").count()) problems.push("the desk is reminded too early");
  console.log("  " + sh("warp.sh", "36h"));
  const own = buyParts[buyParts.length - 1];
  const reminder = B.desk.locator(`[data-testid=owned-answer][data-part="${own.idx}"]`);
  await reminder.waitFor({ timeout: 120_000 });
  await shot(B.desk, "desk-owned-answers", "[data-testid=owned-answer]", false);
  const buyDeal = await reminder.getAttribute("data-deal");
  await reminder.getByTestId("not-received").click();
  await until(async () => (await disputedBy(buyDeal, own.idx)) === B.addr.toLowerCase(), "B's own “Not received” opened the dispute", 180_000);
  await go(shopOf(own.handle).page, `/toman-dispute?deal=${buyDeal}&part=${own.idx}`);
  await shopOf(own.handle).page.getByTestId("dispute-give-way").waitFor();
  await shot(shopOf(own.handle).page, "rep-dispute-by-sarraf", "[data-testid=dispute-give-way]");
  await arrivedAfterAll(shopOf(own.handle).page);
  ok(`part ${own.idx}: disputed by B, then confirmed by ${own.handle}`);

  step("13. each shop checks its bank and the name, and confirms: the escrow pays the customer");
  const unanswered = buyParts.filter((p) => p.idx !== own.idx);
  for (const h of new Set(unanswered.map((p) => p.handle))) {
    const s = shopOf(h);
    await go(s.page, "/representative");
    const n = unanswered.filter((p) => p.handle === h).length;
    for (let i = 0; i < n; i++) {
      const c = s.page.locator("[data-testid=rep-order][data-direction=buy] [data-testid=part-confirm]").first();
      await c.waitFor();
      if (i === 0) await shot(s.page, "rep-large-confirm", "[data-testid=part-confirm]");
      await c.getByTestId("part-name-matches").check();
      await c.getByTestId("part-confirm-go").click();
      await until(async () => (await s.page.locator("[data-testid=rep-order][data-direction=buy] [data-testid=part-confirm]").count()) === n - i - 1, `${h} confirmed ${i + 1}`, 180_000);
    }
  }
  await go(cust, `/large-toman?order=${encodeURIComponent(buyId)}`);
  await cust.locator("[data-testid=order][data-state=done]").waitFor({ timeout: 180_000 });
  const got = (await read(DEP.iouToken, "totalBalanceOf", [custAddr])) - custHawala;
  if (got !== 2_000_000_000n) problems.push(`the customer got ${got}, want 2,000 USDT`);
  await shot(cust, "customer-large-buy-done", "[data-testid=order]");
  ok("2,000 USDT to the customer");

  step("14. lists: the customer's large orders, the desk's");
  await go(cust, "/large-toman");
  await cust.getByTestId("large-terms").waitFor();
  await shot(cust, "customer-large-list", "[data-testid=large-terms]");
  await go(B.desk, "/desk/large-orders");
  await B.desk.getByTestId("desk-order-row").first().waitFor();
  await shot(B.desk, "desk-large-list", "[data-testid=desk-order-row]", false);
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nTOMAN LARGE E2E FAILED");
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nTOMAN LARGE E2E OK");
