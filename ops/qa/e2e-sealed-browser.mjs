// e2e-sealed-browser.mjs — one member pays another by @handle through the UI with
// virtual passkeys, on a LOCAL anvil stack (31337) of your own (never the live
// qa ports), set up as for e2e-toman-flow1.mjs, with QA_HOME exported:
//
//   OUT=<dir> node ops/qa/e2e-sealed-browser.mjs $PUBLIC_ORIGIN
//
// Two certified desks with a member each. Ali (of A) pays Sara (of B): the
// confirmation shows her sarraf and the code of her own Receive screen, and the
// payment arrives by itself. No answer of the server to Ali's phone and no
// screen contains her address. Then the server stops right after it gave out a
// seal: the payment waits, and after ten minutes Ali takes it back.
// Screens are shot at 360px in en and fa.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// The qa maintainer (deploy-v1.sh: anvil #2, a PUBLIC dev key) names the desks, as /admin does.
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-sealed-browser.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-sealed-browser";
mkdirSync(OUT, { recursive: true });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
if (!DEP.sealedPay) throw new Error("no sealedPay in the deployment");
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const abi = parseAbi([
  "function totalBalanceOf(address) view returns (uint256)",
  "function balanceOf(address,uint256) view returns (uint256)",
  "function floor() view returns (uint256)",
  "function tankOf(address) view returns (uint256)",
  "function backingOf(address) view returns (uint256)",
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
async function certify(d, name) {
  await nameDesk(d.addr, name);
  await d.desk.goto(`${BASE}/desk`);
  sh("approve-business.sh", d.addr); // the business check, done by hand in real life
  await d.desk.getByRole("button", { name: "Evaluate" }).click();
  await d.desk.getByText("Certified", { exact: true }).first().waitFor();
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${d.addr}`)).json()).certifiedOnChain === true, `${name} indexed certification`);
  ok(`${name} certified`);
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

const held = (a) => read(DEP.iouToken, "totalBalanceOf", [a]);

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
let stopped = false;
try {
  step("setup: two certified desks, a member each; A gives Ali 20 USDT");
  const A = await deskUp(browser, "deskA");
  const B = await deskUp(browser, "deskB");
  console.log("  " + sh("warp.sh", "twab"));
  await certify(A, "Sarafi Ferdowsi");
  await certify(B, "Sarafi Golestan");
  const stamp = Date.now().toString(36).slice(-5);
  const ALI = `ali-${stamp}`, SARA = `sara-${stamp}`;
  const { page: ali, addr: aliAddr } = await member(browser, A, "Ali", ALI);
  const { page: sara, addr: saraAddr } = await member(browser, B, "Sara", SARA);
  await A.desk.goto(`${BASE}/desk/counter`);
  await A.desk.getByPlaceholder("@handle / 0x…").fill(aliAddr);
  await A.desk.getByPlaceholder("0.00").fill("20");
  await A.desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await held(aliAddr)) >= 20_000_000n, "issue to Ali");

  let told = 0;
  ali.on("response", async (r) => {
    if (!r.url().includes("/_indexer/")) return;
    const body = await r.text().catch(() => "");
    told++;
    if (body.toLowerCase().includes(saraAddr.slice(2).toLowerCase())) problems.push(`PRIVACY: ${new URL(r.url()).pathname} names Sara's account`);
  });
  const confirm = ali.getByTestId("confirm-payment");
  const review = async (amount) => {
    await ali.goto(`${BASE}/pay?to=@${SARA}&amount=${amount}`);
    await ali.getByRole("button", { name: "Pay now" }).click();
    await confirm.waitFor();
  };

  step("1. Ali pays Sara 5: her sarraf and her own code on the confirmation");
  await go(sara, "/receive");
  await sara.getByRole("button", { name: "Show my check code", exact: true }).or(sara.getByRole("button", { name: "Show my code", exact: true })).first().click(); // signs in once
  const code = (await sara.getByTestId("my-check-code").textContent()).trim();
  await review(5);
  if ((await ali.getByTestId("confirm-code").textContent()).trim() !== code) throw new Error("the two codes differ");
  if (!(await ali.getByTestId("confirm-sarraf").textContent()).includes("Sarafi Golestan")) throw new Error("not Sara's sarraf");
  await ali.getByTestId("first-time").waitFor();
  await assertNoAddress(ali, "confirmation");
  await ali.screenshot({ path: `${OUT}/confirm-en.png`, fullPage: true });
  await confirm.getByRole("button", { name: "Confirm payment" }).click();
  const t0 = Date.now();
  await until(async () => (await held(saraAddr)) === 5_000_000n, "Sara has it");
  ok(`arrived within ${((Date.now() - t0) / 1000).toFixed(0)} s of the tap`);
  await ali.getByText(`→ @${SARA}`).first().waitFor();
  await assertNoAddress(ali, "paid");

  step("2. both histories name the other one, without an address");
  for (const [page, other, name] of [[ali, SARA, "home-ali"], [sara, ALI, "home-sara"]]) {
    await page.goto(`${BASE}/`);
    await page.getByRole("button", { name: "Show full history" }).click(); // names need the signed-in history
    await page.getByText(`@${other}`).first().waitFor();
    await shot(page, name, `text=@${other}`);
  }

  step("3. a second payment: Sara is no longer a first-time payee");
  await review(1);
  if (await ali.getByTestId("first-time").count()) throw new Error("first-time again");
  await confirm.getByRole("button", { name: "Confirm payment" }).click();
  await until(async () => (await held(saraAddr)) === 6_000_000n, "the second one");
  ok("arrived");

  step("4. the server stops after giving out a seal: the payment waits, then Ali takes it back");
  const before = await held(aliAddr);
  await review(2);
  await ali.route("**/_indexer/pay/seal", async (route) => {
    const answer = await route.fetch();
    if (answer.ok()) { stopped = true; sh("stack.sh", "stop", "indexer"); }
    await route.fulfill({ response: answer });
  });
  await confirm.getByRole("button", { name: "Confirm payment" }).click();
  const waiting = "[data-testid=sealed-payment][data-status=waiting]";
  await ali.locator(waiting).waitFor();
  if ((await held(aliAddr)) !== before - 2_000_000n) throw new Error("the money did not leave Ali");
  await shot(ali, "sealed-waiting", waiting);
  await pub.request({ method: "evm_increaseTime", params: [601] });
  await pub.request({ method: "evm_mine", params: [] });
  // The phone's clock goes as far as the chain's.
  const skew = Number((await pub.getBlock()).timestamp) * 1000 - Date.now() + 1000;
  await ali.evaluate((ms) => { const real = Date.now.bind(Date); Date.now = () => real() + ms; }, skew);
  await ali.locator("[data-testid=sealed-payment][data-status=due]").waitFor();
  await shot(ali, "sealed-due", "[data-testid=sealed-take-back]");
  await ali.getByTestId("sealed-take-back").click();
  await until(async () => (await held(aliAddr)) === before, "the money is back with Ali");
  await ali.locator("[data-testid=sealed-payment][data-status=returned]").waitFor();
  await shot(ali, "sealed-returned", "[data-testid=sealed-payment][data-status=returned]");
  if ((await held(saraAddr)) !== 6_000_000n) throw new Error("Sara's balance moved");
  ok("taken back without the server");
  if (!told) throw new Error("no answer of the server was looked at");
  ok(`${told} answers to Ali's phone, none with Sara's address`);
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  if (stopped) sh("stack.sh", "start", "indexer");
}
// With the server stopped on purpose, its routes answer 502.
const real = problems.filter((p) => !(stopped && /\(at "4\. /.test(p) && /→ 50[234]$/.test(p)));
if (real.length) {
  console.log("\nSEALED PAYMENT BROWSER E2E FAILED");
  for (const p of real) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nSEALED PAYMENT BROWSER E2E OK");
