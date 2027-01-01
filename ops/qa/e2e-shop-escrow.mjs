#!/usr/bin/env node
// e2e-shop-escrow.mjs — online shopping with buyer protection through the UI
// with virtual passkeys, on an anvil FORK of Celo mainnet. FORK ONLY: it funds
// and time-warps with ops/qa/fork/*.sh. Run it against a held rehearsal:
//
//   HOLD=1 ops/prod/dress-rehearsal.sh --quick
//   E2E_RPC=http://127.0.0.1:<APORT> E2E_DEPLOYMENT=$T/prod/deployments/42220.json \
//   E2E_MAINTAINER_KEYS=<file with MAINTAINER_KEY=anvil dev key> NODE_EXTRA_CA_CERTS=$T/caddy/caddy/pki/authorities/local/root.crt \
//   E2E_CHROMIUM_ARGS=--ignore-certificate-errors-spki-list=<leaf> OUT=<dir> \
//     node ops/qa/e2e-shop-escrow.mjs https://localhost:<ROOT_PORT>
//
// The sarraf registers a shop; a customer pays into escrow; one order goes
// through a problem, a partial offer, the sarraf's ruling and an appeal to the
// maintainer; one is released after seven days; one is declined. Every new
// screen is shot at 390px in en and fa, and members' pages are swept for
// addresses.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
const pwReq = createRequire("/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
const sarrafSlug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;

const BASE = process.argv[2];
const RPC = process.env.E2E_RPC;
const DEP_FILE = process.env.E2E_DEPLOYMENT;
const KEYS = process.env.E2E_MAINTAINER_KEYS;
if (!BASE || !RPC || !DEP_FILE || !KEYS) throw new Error("usage: E2E_RPC=… E2E_DEPLOYMENT=… E2E_MAINTAINER_KEYS=… node e2e-shop-escrow.mjs <baseUrl>");
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(RPC)) throw new Error("E2E_RPC must be a local anvil fork");
process.env.FORK_RPC = RPC;
const OUT = process.env.OUT ?? "/tmp/e2e-shop-escrow";
mkdirSync(OUT, { recursive: true });
const TOOLS = new URL("./fork/", import.meta.url).pathname;
const sh = (script, ...args) => execFileSync(`${TOOLS}${script}`, args, { encoding: "utf8" }).trim();
const DEP = JSON.parse(readFileSync(DEP_FILE, "utf8"));
const chain = defineChain({ id: 42220, name: "celo-fork", nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const abi = parseAbi([
  "function totalBalanceOf(address) view returns (uint256)",
  "function tankOf(address) view returns (uint256)",
  "function orderCount() view returns (uint256)",
  "function backingOf(address) view returns (uint256)",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const balance = async (a) => Number(await read(DEP.iouToken, "totalBalanceOf", [a])) / 1e6;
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

function watch(page, name) {
  // A refused sponsored operation is otherwise only "that did not work" on screen.
  page.on("response", async (r) => {
    if (!new URL(r.url()).pathname.startsWith("/_bundler")) return;
    const j = await r.json().catch(() => null);
    if (/SendUserOperation|EstimateUserOperation/.test(r.request().postData() ?? "")) console.log(`  [${name}] ${r.request().postDataJSON()?.method} → ${r.status()}`);
    if (j?.error) console.log(`  [${name} bundler] ${r.request().postDataJSON()?.method}: ${JSON.stringify(j.error).slice(0, 400)}`);
  });
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (r.status() >= 400 && u.origin === origin) problems.push(`${name}: ${r.request().method()} ${u.pathname} → ${r.status()}`);
  });
}

async function persona(browser, name) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await context.addInitScript(() => {
    try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {}
  });
  const page = await context.newPage();
  if (name !== "desk") await page.addLocatorHandler(page.getByTestId("words-step"), (d) => d.getByRole("button", { name: /^(Later|بعداً)$/ }).click({ timeout: 5_000 }).catch(() => {}));
  watch(page, name);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  page.setDefaultTimeout(90_000);
  return page;
}

/** The maintainer signs with an injected wallet holding anvil's dev key. */
async function maintainerPage(browser) {
  const key = /^MAINTAINER_KEY=(0x[0-9a-f]{64})$/m.exec(readFileSync(KEYS, "utf8"))[1];
  const acct = privateKeyToAccount(key);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(() => { try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {} });
  const page = await context.newPage();
  watch(page, "maintainer");
  const rpc = async (method, params) =>
    (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json());
  // A fork that cannot fetch some state from its source silently drops the
  // transaction; a wallet keeps what it signed and sends it again.
  async function sendKept(tx) {
    const nonce = Number((await rpc("eth_getTransactionCount", [acct.address, "pending"])).result);
    const raw = await acct.signTransaction({ chainId: 42220, type: "eip1559", nonce, to: tx.to, data: tx.data,
      gas: BigInt(tx.gas ?? 600_000), maxFeePerGas: 400_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
    const hash = keccak256(raw);
    void (async () => {
      for (let i = 0; i < 12; i++) {
        const r = await rpc("eth_sendRawTransaction", [raw]);
        await new Promise((done) => setTimeout(done, 5000));
        if ((await rpc("eth_getTransactionReceipt", [hash])).result) return;
        console.log(`  (maintainer transaction not mined, sending again${r.error ? `: ${r.error.message}` : ""})`);
      }
    })();
    return hash;
  }
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [acct.address];
    if (method === "eth_chainId") return "0xa4ec";
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return acct.signMessage({ message: { raw: params[0] } });
    if (method === "eth_sendTransaction") return sendKept(params[0]);
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) });
    const j = await res.json();
    if (method === "eth_sendTransaction") console.log(`  maintainer sends → ${j.result ?? JSON.stringify(j.error)}`);
    if (j.error) console.log(`  [maintainer rpc] ${method}: ${JSON.stringify(j.error).slice(0, 300)}`);
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
  await page.addInitScript(() => {
    const ls = {};
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []),
      on: (e, f) => { (ls[e] ??= []).push(f); }, removeListener: (e, f) => { ls[e] = (ls[e] ?? []).filter((x) => x !== f); } };
  });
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
  const hit = html.match(/0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{2,}…/);
  if (hit) problems.push(`PRIVACY ${where}: ${html.slice(Math.max(0, hit.index - 80), hit.index + 60)}`);
}

/** Move inside the running app: a reload would drop the read session. */
async function go(page, path) {
  if (!page.url().startsWith(BASE)) return page.goto(`${BASE}${path}`);
  await page.evaluate((p) => { history.pushState({}, "", p); dispatchEvent(new PopStateEvent("popstate")); }, path);
}
const setLocale = (page, l) => page.locator('header select:has(option[value="fa"])').selectOption(l);

let n = 0;
async function shot(page, name, ready) {
  const file = String(++n).padStart(2, "0");
  for (const loc of ["en", "fa"]) {
    await setLocale(page, loc);
    await page.locator(ready).first().waitFor();
    await page.waitForTimeout(900);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) problems.push(`${name} ${loc}: page scrolls ${over}px sideways`);
    const f = `${OUT}/${file}-${name}-${loc}.png`;
    await page.screenshot({ path: f, fullPage: true });
    if (!/^(desk|admin)/.test(name)) await assertNoAddress(page, `${name} ${loc}`);
    console.log(`  📸 ${f}`);
  }
  await setLocale(page, "en");
}
const order = (status) => `[data-testid=shop-order][data-status=${status}]`;
const press = (page, id) => page.getByTestId(`shop-${id}`).click();

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
try {
  step("setup: a new sarraf deposits and is certified");
  const desk = await persona(browser, "desk");
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  console.log("  " + sh("fund.sh", deskAddr, "0", "30000"));
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("tank-add").click();
  await until(async () => (await read(DEP.paymaster, "tankOf", [deskAddr])) > 0n, "tank filled");
  await desk.reload();
  await desk.getByTestId("words-step").getByRole("button", { name: "Write down my 12 words" }).click();
  const dialog = desk.getByTestId("words-setup");
  const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  for (const input of await dialog.locator("[data-testid^=word-check-]").all())
    await input.fill(words[Number((await input.getAttribute("data-testid")).split("-").pop()) - 1]);
  await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  await desk.getByPlaceholder("0.00").first().fill("20000");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await until(async () => (await read(DEP.reservePool, "backingOf", [deskAddr])) > 0n, "deposit");
  console.log("  " + sh("warp.sh", "twab"));
  await desk.reload();
  sh("approve-business.sh", deskAddr); // the business check, done by hand in real life
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await desk.getByText("Certified", { exact: true }).first().waitFor();
  await new Promise((r) => setTimeout(r, 20_000));
  await until(async () => (await (await fetch(`${BASE}/_indexer/sarraf/${deskAddr}`)).json()).certifiedOnChain === true, "indexed certification");

  step("setup: a shop and a customer join and claim names");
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
    await desk.getByTestId("join-level").first().selectOption(name.startsWith("shop") ? "2" : "1"); // what was checked
    await desk.getByRole("button", { name: "Approve" }).first().click();
    await desk.getByText(name, { exact: true }).waitFor({ state: "detached" });
    const handle = `${name}-${addr.slice(2, 8).toLowerCase()}`;
    await page.goto(`${BASE}/`);
    const consent = page.getByTestId("recovery-consent");
    if (await consent.waitFor({ timeout: 20_000 }).then(() => true, () => false))
      await consent.getByRole("button", { name: "Keep it off" }).click().catch(() => {});
    await page.getByLabel("Handle").fill(handle);
    await page.getByRole("button", { name: "Claim handle" }).click();
    await page.getByTestId("my-handle").waitFor();
    people[name] = { page, addr, handle };
  }
  const { page: shop, addr: shopAddr, handle: shopHandle } = people.shop;
  const { page: cust, addr: custAddr } = people.customer;
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle / 0x…").fill(custAddr);
  await desk.getByPlaceholder("0.00").fill("300");
  await desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await balance(custAddr)) === 300, "issue to the customer");
  ok(`customer ${custAddr} has 300 · shop ${shopAddr}`);

  step("1. the sarraf makes the member a shop");
  await desk.goto(`${BASE}/desk/shopping`);
  await desk.getByTestId("desk-shop-who").fill(`@${shopHandle}`);
  await desk.getByTestId("desk-shop-add").click();
  await desk.getByText(`@${shopHandle}`).waitFor();
  await shot(desk, "desk-shops", "[data-testid=desk-shop-add]");

  const held0 = await balance(DEP.shopEscrow);
  const pay = async (amount, details) => {
    const before = Number(await read(DEP.shopEscrow, "orderCount"));
    await go(cust, "/shopping/new");
    await cust.getByTestId("shop-who").fill(`@${shopHandle}`);
    await cust.getByTestId("shop-amount").fill(String(amount));
    await cust.getByTestId("shop-details").fill(details);
    await until(async () => !(await cust.getByTestId("shop-pay").isDisabled()), "pay button");
    if (before === 0) await shot(cust, "buyer-new-order", "[data-testid=shop-pay]");
    await press(cust, "pay");
    await until(async () => Number(await read(DEP.shopEscrow, "orderCount")) === before + 1, "order on chain");
    await cust.getByTestId(`shop-order-${before + 1}`).waitFor();
    return before + 1;
  };

  step("2. the customer pays; the shop accepts, sends and records delivery");
  const first = await pay(40, "A blue scarf. Tehran, Valiasr St. 12, unit 3");
  if ((await balance(custAddr)) !== 260 || (await balance(DEP.shopEscrow)) !== held0 + 40) throw new Error("money not held");
  ok("40 held by the escrow, not by the shop");
  await shot(cust, "buyer-list", `[data-testid=shop-order-${first}]`);
  await go(cust, `/shopping/${first}`);
  await shot(cust, "buyer-order-paid", order("paid"));
  await go(shop, "/");
  await shop.getByTestId("home-shopping").click();
  await shop.getByTestId(`shop-order-${first}`).waitFor();
  await shot(shop, "shop-sales", `[data-testid=shop-order-${first}]`);
  await shop.getByTestId(`shop-order-${first}`).click();
  await press(shop, "accept");
  await shop.locator(order("accepted")).waitFor();
  await shop.getByTestId("shop-text").fill("Post, tracking 4471-22");
  await shot(shop, "shop-order-send", order("accepted"));
  await press(shop, "ship");
  await shop.locator(order("shipped")).waitFor();
  await press(shop, "delivered");
  await shop.locator(order("delivered")).waitFor();
  await cust.locator(order("delivered")).waitFor();
  await shot(cust, "buyer-order-delivered", order("delivered"));

  step("3. problem → partial offer → sarraf rules → shop appeals → maintainer decides");
  await cust.getByTestId("shop-text").fill("The scarf is torn at one end.");
  await press(cust, "reportProblem");
  await shop.locator(order("problem")).waitFor();
  await shop.getByTestId("shop-part").fill("10");
  await shop.getByTestId("shop-text").fill("It is a small thread. I can return 10.");
  await shot(shop, "shop-order-answer", order("problem"));
  await press(shop, "answer");
  await cust.locator(order("answered")).waitFor();
  await shot(cust, "buyer-order-offer", order("answered"));
  await cust.getByTestId("shop-text").fill("10 is not enough, it cannot be worn.");
  await press(cust, "dispute");
  await cust.locator(order("disputed")).waitFor();
  await go(desk, "/desk/shopping");
  await desk.getByTestId(`shop-order-${first}`).click();
  await desk.locator(order("disputed")).waitFor();
  await desk.getByTestId("shop-part").fill("15");
  await desk.getByTestId("shop-text").fill("The photo shows a short tear.");
  await shot(desk, "desk-judge", order("disputed"));
  await press(desk, "decide");
  await shop.locator(order("decided")).waitFor();
  await shop.getByTestId("shop-text").fill("The tear was not there when I sent it.");
  await shot(shop, "shop-order-ruled", order("decided"));
  await press(shop, "appeal");
  await shop.locator(order("appealed")).waitFor();
  const adm = await maintainerPage(browser);
  await adm.goto(`${BASE}/admin`);
  await adm.getByRole("button", { name: "Use a browser / hardware wallet" }).click();
  await adm.getByTestId("admin-tab-shopping").click();
  // Only this run's order: a held stack may carry earlier runs' appeals.
  const appeal = adm.locator(order("appealed")).filter({ hasText: `@${shopHandle}` });
  await appeal.waitFor();
  await appeal.getByTestId("shop-part").fill("20");
  await appeal.getByTestId("shop-text").fill("Half each.");
  await shot(adm, "admin-appeal", order("appealed"));
  await appeal.getByTestId("shop-decide").click();
  await cust.locator(order("closed")).waitFor();
  await until(async () => (await balance(custAddr)) === 280 && (await balance(shopAddr)) === 20, "split 20/20");
  ok("closed by the maintainer: buyer +20, shop +20");
  await shot(cust, "buyer-order-closed", order("closed"));

  step("4. no complaint: released seven days after delivery");
  const second = await pay(30, "Saffron, 2 g. Shiraz, Zand Blvd. 5");
  await go(shop, `/shopping/${second}`);
  await press(shop, "accept");
  await shop.locator(order("accepted")).waitFor();
  await press(shop, "ship");
  await shop.locator(order("shipped")).waitFor();
  await press(shop, "delivered");
  await shop.locator(order("delivered")).waitFor();
  if (await shop.getByTestId("shop-settle").count()) throw new Error("release offered before the 7 days");
  console.log("  " + sh("warp.sh", "7d"));
  await shop.getByTestId("shop-settle").waitFor();
  await shot(shop, "shop-order-due", order("delivered"));
  await press(shop, "settle");
  await until(async () => (await balance(shopAddr)) === 50, "release");
  ok("released: shop +30");

  step("5. the shop declines an order: refunded");
  const third = await pay(25, "Tea, 1 kg");
  await go(shop, `/shopping/${third}`);
  await press(shop, "refund");
  await until(async () => (await balance(custAddr)) === 250, "refund");
  if ((await balance(DEP.shopEscrow)) !== held0) throw new Error("escrow holds more than before");
  ok("refunded: buyer +25, escrow empty");

  step("5b. the sarraf removes the buyer: the report is still sponsored");
  const fourth = await pay(5, "Dates, 1 kg");
  await go(shop, `/shopping/${fourth}`);
  await press(shop, "accept");
  await shop.locator(order("accepted")).waitFor();
  await press(shop, "ship");
  await shop.locator(order("shipped")).waitFor();
  const cast = (...args) => execFileSync("cast", [...args, "--rpc-url", RPC], { encoding: "utf8" });
  cast("rpc", "anvil_impersonateAccount", deskAddr);
  cast("rpc", "anvil_setBalance", deskAddr, "0x8ac7230489e80000");
  cast("send", DEP.memberRegistry, "removeMember(address)", custAddr, "--from", deskAddr, "--unlocked");
  cast("rpc", "anvil_setBalance", deskAddr, "0x0");
  await cust.goto(`${BASE}/`);
  await cust.getByTestId("home-shopping").click();
  await cust.getByTestId(`shop-order-${fourth}`).click();
  await cust.getByTestId("shop-text").fill("Nothing arrived.");
  await press(cust, "reportProblem");
  await cust.locator(order("problem")).waitFor();
  ok("removed buyer reported the problem from the app");
  await shot(cust, "buyer-removed-report", order("problem"));

  step("6. help");
  await go(cust, "/help/shopping");
  await shot(cust, "help-buyer", "[data-testid=help-article]");
  await go(desk, "/desk/help/shopping");
  await shot(desk, "desk-help", "[data-testid=help-article]");
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log(`\nSHOP ESCROW E2E FAILED`);
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nSHOP ESCROW E2E OK");
