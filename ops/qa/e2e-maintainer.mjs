#!/usr/bin/env node
// e2e-maintainer.mjs — the sarraf's business form and the maintainer app
// (/maintainer), through the UI with a virtual passkey and injected browser
// wallets, on a LOCAL anvil stack (31337) of your own (never the live qa
// ports). Set the stack up as e2e-toman-flow1.mjs says, then:
//
//   OUT=<dir> node ops/qa/e2e-maintainer.mjs $PUBLIC_ORIGIN
//
// A new desk deposits and sends its business details; a wrong phone number is
// refused first. A stranger's wallet sees no decisions. The business approver
// signs in, reads exactly what was sent, and asks for a change; the desk reads
// the request and sends again; the approver approves the new details from their
// own check. The desk changes them once more: the approval comes up again, and
// the approver withdraws it. The maintainer sees every tab, the approver only
// two. Screens are shot at 360px in en and fa.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, http, defineChain, parseAbi, parseEther } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// PUBLIC anvil dev keys: #0 deployer (a stranger here), #2 maintainer (deploy-v1.sh), #7 the approver.
const DEPLOYER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const APPROVER = privateKeyToAccount("0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-maintainer.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-maintainer";
mkdirSync(OUT, { recursive: true });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = (account) => createWalletClient({ account, chain, transport: http(RPC) });
const abi = parseAbi([
  "function backingOf(address) view returns (uint256)",
  "function businessApprover() view returns (address)",
  "function businessApprovedAt(address) view returns (uint64)",
  "function approvalEndsAt(address) view returns (uint64)",
  "function setBusinessApprover(address)",
  "function depositFor(address) payable",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const sh = (s, ...a) => execFileSync(`${QA}${s}`, a, { encoding: "utf8" }).trim();
const step = (s) => console.log(`\n== ${s}`);
const ok = (c, s) => { if (!c) throw new Error(`FAIL: ${s}`); console.log(`  ✓ ${s}`); };
async function until(f, what, ms = 90_000) {
  const t0 = Date.now();
  while (!(await f().catch(() => false))) {
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`  ✓ ${what}`);
}

const problems = [];
async function persona(browser, name, account) {
  const context = await browser.newContext({ viewport: { width: 360, height: 780 }, reducedMotion: "reduce" });
  await context.addInitScript(() => { try { if (!localStorage.getItem("dovizir.locale")) localStorage.setItem("dovizir.locale", "en"); } catch {} });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`));
  page.on("dialog", (d) => d.accept());
  page.setDefaultTimeout(60_000);
  if (account) await inject(page, account);
  else {
    await page.addLocatorHandler(page.getByTestId("words-step"), (d) => d.getByRole("button", { name: /^(Later|بعداً)$/ }).click({ timeout: 5_000 }).catch(() => {}));
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  }
  return page;
}
/** A browser wallet holding one dev key. */
async function inject(page, account) {
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [account.address];
    if (method === "eth_chainId") return "0x7a69";
    if (method.startsWith("wallet_")) return null;
    if (method === "eth_sendTransaction") return wallet(account).sendTransaction({ to: params[0].to, data: params[0].data, value: BigInt(params[0].value ?? 0) });
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return account.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return account.signMessage({ message: { raw: params[0] } });
    return pub.request({ method, params: params ?? [] });
  });
  await page.addInitScript(() => {
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []), on() {}, removeListener() {} };
  });
}
async function createWallet(page, url, label) {
  await page.goto(`${BASE}${url}`);
  await page.getByRole("button", { name: label }).click();
  await page.getByRole("button", { name: "Create my wallet" }).click();
  await page.getByText("Your wallet is ready!").waitFor();
  await page.getByRole("button", { name: "Go to my wallet" }).click();
  const credential = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  return (await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential }), DEP.recoveryModule], version: "1.1" })).address;
}
let n = 0;
async function shot(page, name, ready) {
  const file = String(++n).padStart(2, "0");
  const locale = async (l) => {
    const select = page.locator('header select:has(option[value="fa"])').first();
    if (await select.count()) return select.selectOption(l);
    await page.evaluate((v) => localStorage.setItem("dovizir.locale", v), l); // the welcome page has no header
    await page.reload();
  };
  for (const l of ["en", "fa"]) {
    await locale(l);
    await page.locator(ready).first().waitFor();
    await page.waitForTimeout(900);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0) problems.push(`${name} ${l}: page scrolls ${over}px sideways`);
    await page.screenshot({ path: `${OUT}/${file}-${name}-${l}.png`, fullPage: true });
  }
  await locale("en");
  console.log(`  📸 ${file}-${name}`);
}

const browser = await chromium.launch();
try {
  await wallet(MAINTAINER).writeContract({ address: DEP.sarrafRegistry, abi, functionName: "setBusinessApprover", args: [APPROVER.address] });
  await wallet(DEPLOYER).sendTransaction({ to: APPROVER.address, value: parseEther("1") });
  await until(async () => (await read(DEP.sarrafRegistry, "businessApprover")) === APPROVER.address, "an approver is named");

  step("a desk deposits and sends its business details");
  const desk = await persona(browser, "desk");
  const D = await createWallet(desk, "/welcome", "Continue without an invite");
  sh("fund.sh", D, "1", "900");
  await wallet(DEPLOYER).writeContract({ address: DEP.paymaster, abi, functionName: "depositFor", args: [D], value: parseEther("105") });
  await desk.goto(`${BASE}/desk`);
  await desk.getByPlaceholder("0.00").first().fill("500");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await until(async () => (await read(DEP.reservePool, "backingOf", [D])) > 0n, "USDT in the pool");
  const card = desk.getByTestId("business-card");
  const state = (s) => desk.locator(`[data-testid=business-card][data-state=${s}]`);
  const openCard = async () => {
    await desk.goto(`${BASE}/desk/members`);
    await card.waitFor();
    const open = desk.getByTestId("business-open");
    await open.or(desk.getByTestId("business-state")).first().waitFor();
    if (await open.isVisible()) await open.click();
    await desk.getByTestId("business-state").waitFor();
  };
  await openCard();
  await shot(desk, "business-form", "[data-testid=business-card]");
  if (!(await desk.getByTestId("business-state").isVisible())) await openCard(); // the language changed under it
  const fill = async (o) => { for (const [k, v] of Object.entries(o)) await desk.getByTestId(`business-${k}`).fill(v); };
  await fill({ name: "Sarafi Ferdowsi", address: "12 Ferdowsi St, Tehran", phone: "12", since: "2015", telegram: "@sarafi_ferdowsi" });
  await desk.getByTestId("business-send").click();
  await desk.locator('[data-testid=business-phone][aria-invalid="true"]').waitFor();
  ok(true, "a wrong phone number is refused on the page");
  await fill({ phone: "+982112345678" });
  await desk.getByTestId("business-send").click();
  await state("waiting").or(state("checking")).first().waitFor();
  await desk.getByTestId("business-given").getByText("Sarafi Ferdowsi").waitFor();
  await shot(desk, "business-sent", "[data-testid=business-given]");

  step("a stranger's wallet sees no decisions");
  const open = async (page, path, ready) => {
    await page.goto(`${BASE}${path}`);
    const target = page.getByTestId(ready).first();
    const connect = page.getByTestId("maintainer-no-wallet").getByTestId("maintainer-wallet");
    await target.or(connect).first().waitFor();
    if (await connect.isVisible()) await connect.click();
    await target.waitFor();
  };
  const stranger = await persona(browser, "stranger", DEPLOYER);
  await open(stranger, "/maintainer", "maintainer-wrong-account");
  ok((await stranger.getByTestId("maintainer-item").count()) === 0, "nothing is listed");

  step("the approver signs in and reads what was sent");
  const approver = await persona(browser, "approver", APPROVER);
  await open(approver, "/maintainer", "maintainer-sign-in");
  await approver.getByTestId("maintainer-sign-in").getByRole("button").click();
  const items = approver.getByTestId("maintainer-item");
  await items.first().waitFor({ timeout: 180_000 }); // the rules run with each sync, and once a minute
  ok((await approver.locator("nav a").count()) === 2, "the approver has two tabs");
  await shot(approver, "inbox-approver", "[data-testid=maintainer-item]");
  await items.first().click();
  await approver.getByTestId("given-name").getByText("Sarafi Ferdowsi").waitFor();
  await approver.getByTestId("given-address").getByText("12 Ferdowsi St, Tehran").waitFor();
  await shot(approver, "check", "[data-testid=given-name]");
  const first = approver.url();

  step("the approver asks for a change; the desk reads it and sends again");
  await approver.getByTestId("given-ask").click();
  await approver.getByTestId("given-ask-text").fill("Please give the number on your licence");
  await approver.getByTestId("given-ask-send").click();
  await approver.getByTestId("given-ask-done").waitFor();
  await openCard();
  await desk.getByTestId("business-request").getByText("Please give the number on your licence").waitFor();
  await shot(desk, "business-change", "[data-testid=business-request]");
  await fill({ address: "12 Ferdowsi St, Tehran, licence 4471" });
  await desk.getByTestId("business-send").click();
  await state("waiting").or(state("checking")).first().waitFor();

  step("the earlier check says that the details changed; the new one is approved");
  const inbox = async (want) => {
    await until(async () => {
      await approver.locator('nav a[href="/maintainer"]').click(); // inside the app: a reload signs out
      await items.first().or(approver.getByTestId("maintainer-empty")).first().waitFor({ timeout: 20_000 });
      return want(await items.evaluateAll((els) => els.map((e) => e.getAttribute("href"))));
    }, "the approver's list is up to date", 180_000);
  };
  const path = new URL(first).pathname;
  let href;
  await inbox((l) => (href = l.find((h) => h !== path), l.length === 1 && !!href));
  await items.first().click();
  await approver.getByTestId("given-address").first().getByText(/licence 4471/).waitFor();
  ok((await approver.getByTestId("given-earlier").count()) === 1, "the earlier details are kept beside them");
  await approver.getByTestId("maintainer-approveBusiness").click();
  await approver.getByTestId("maintainer-say").waitFor();
  await shot(approver, "approve", "[data-testid=maintainer-decision]");
  if (!(await approver.getByTestId("maintainer-sign").isVisible())) await approver.getByTestId("maintainer-approveBusiness").click();
  await approver.getByTestId("maintainer-sign").click();
  await until(async () => (await read(DEP.sarrafRegistry, "businessApprovedAt", [D])) > 0n, "approved on the chain");
  await until(async () => { await openCard(); return state("approved").isVisible(); }, "the desk reads that it is approved", 120_000);

  step("changed details bring the approval up again, and the approver withdraws it");
  await desk.getByTestId("business-edit").click();
  await fill({ address: "40 Enghelab St, Tehran" });
  await desk.getByTestId("business-send").click();
  await desk.getByTestId("business-given").getByText("40 Enghelab St, Tehran").waitFor();
  await inbox((l) => l.length === 1 && l[0].includes("recheck"));
  await items.first().click();
  await approver.getByTestId("maintainer-withdrawBusiness").click();
  await approver.getByTestId("maintainer-reason").fill("The shop has moved");
  await approver.getByTestId("maintainer-next").click();
  await approver.getByTestId("maintainer-say").waitFor();
  await approver.getByTestId("maintainer-sign").click();
  await approver.waitForTimeout(1_000);
  ok((await read(DEP.sarrafRegistry, "approvalEndsAt", [D])) === 0n, "a short press signs nothing");
  await approver.getByTestId("maintainer-sign").click({ delay: 2_400 });
  await until(async () => (await read(DEP.sarrafRegistry, "approvalEndsAt", [D])) > 0n, "the withdrawal has a date");

  step("the maintainer sees every tab");
  const maintainer = await persona(browser, "maintainer", MAINTAINER);
  await open(maintainer, "/maintainer", "maintainer-sign-in");
  await maintainer.getByTestId("maintainer-sign-in").getByRole("button").click();
  await maintainer.getByTestId("maintainer-item").first().or(maintainer.getByTestId("maintainer-empty")).first().waitFor();
  ok((await maintainer.locator("nav a").count()) === 4, "four tabs");
  for (const tab of ["controls", "money", "health"]) {
    await maintainer.locator(`nav a[href="/maintainer/${tab}"]`).click();
    await maintainer.locator(`nav a[href="/maintainer/${tab}"][aria-current=page]`).waitFor();
    await maintainer.waitForTimeout(2_500);
    await shot(maintainer, `maintainer-${tab}`, "main section");
  }

  if (problems.length) throw new Error(`problems:\n${problems.join("\n")}`);
  console.log("\nE2E MAINTAINER OK");
} catch (e) {
  for (const [i, c] of browser.contexts().entries()) await c.pages()[0]?.screenshot({ path: `${OUT}/fail-${i}.png`, fullPage: true }).catch(() => {});
  throw e;
} finally {
  await browser.close();
}
