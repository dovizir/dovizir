#!/usr/bin/env node
// e2e-new-sarraf.mjs — a sarraf WITHOUT a certification takes its first
// customer, and the business check in /admin, through the UI with virtual
// passkeys, on a LOCAL anvil stack (31337) of your own (never the live qa
// ports). Set the stack up as e2e-toman-flow1.mjs says, then:
//
//   OUT=<dir> node ops/qa/e2e-new-sarraf.mjs $PUBLIC_ORIGIN
//
// A new desk sees what it still needs, deposits USDT and fills its
// network-fee balance. A customer opens its invitation, reads that the sarraf
// is new, and signs twice (request + consent). The desk approves, hands out
// hawala, and is still not certified: the customer and the desk read why there
// are no toman deals yet. The customer cannot take a handle that reads as
// Dovizir's; it takes another, and the maintainer removes that one in /admin.
// The maintainer names an approver there; the approver's wallet opens only the
// business check, approves the business, and withdraws it again. Screens are
// shot at 360px in en and fa.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { confirmAction } from "./confirm-action.mjs";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, createWalletClient, http, defineChain, parseAbi, parseEther, keccak256, toBytes } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// PUBLIC anvil dev keys: #0 deployer, #2 maintainer (deploy-v1.sh), #7 the approver.
const DEPLOYER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const APPROVER = privateKeyToAccount("0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-new-sarraf.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-new-sarraf";
mkdirSync(OUT, { recursive: true });
const DEP = JSON.parse(readFileSync(`${DEPLOYMENTS}/31337.json`, "utf8"));
const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const wallet = (account) => createWalletClient({ account, chain, transport: http(RPC) });
const abi = parseAbi([
  "function sarrafOf(address) view returns (address)",
  "function kycLevelOf(address) view returns (uint8)",
  "function isCertified(address) view returns (bool)",
  "function backingOf(address) view returns (uint256)",
  "function totalBalanceOf(address) view returns (uint256)",
  "function businessApprover() view returns (address)",
  "function businessApprovedAt(address) view returns (uint64)",
  "function approvalEndsAt(address) view returns (uint64)",
  "function depositFor(address) payable",
]);
const read = (address, functionName, args = []) => pub.readContract({ address, abi, functionName, args });
const sh = (s, ...a) => execFileSync(`${QA}${s}`, a, { encoding: "utf8" }).trim();
const slug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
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
  step("a new desk: what it needs before it can add a customer");
  const desk = await persona(browser, "desk");
  const D = await createWallet(desk, "/welcome", "Continue without an invite");
  sh("fund.sh", D, "1", "900");
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByTestId("new-sarraf-needs").getByText(/First deposit at least/).waitFor();
  await shot(desk, "desk-needs", '[data-testid="new-sarraf-needs"] > *');

  step("it fills its network-fee balance and deposits 500 USDT");
  await wallet(DEPLOYER).writeContract({ address: DEP.paymaster, abi, functionName: "depositFor", args: [D], value: parseEther("105") });
  await desk.goto(`${BASE}/desk`);
  await desk.getByPlaceholder("0.00").first().fill("500");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await until(async () => (await read(DEP.reservePool, "backingOf", [D])) > 0n, "USDT in the pool");
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByText("Before you are certified").waitFor();
  await until(async () => (await desk.getByTestId("new-sarraf-needs").locator("> *").count()) === 0, "nothing more is needed");
  await shot(desk, "desk-ready", '[data-testid="manual-needs-invite"]');

  step("a customer opens the invitation and agrees on their own phone");
  const customer = await persona(browser, "customer");
  await customer.goto(`${BASE}/welcome?sarraf=${slug(D)}`);
  await customer.getByTestId("welcome-uncertified").getByText("This sarraf is new. Join only if you know them.").waitFor();
  await shot(customer, "customer-notice", '[data-testid="welcome-uncertified"]');
  const C = await createWallet(customer, `/welcome?sarraf=${slug(D)}`, "Join with this sarraf");
  await customer.getByTestId("sign-twice").waitFor();
  await customer.getByLabel(/Your name/).fill("Sara");
  await shot(customer, "customer-request", '[data-testid="sign-twice"]');
  await customer.getByRole("button", { name: "Send request" }).click();
  await customer.getByText(/Request sent/).waitFor();

  step("the desk approves with that consent, and hands out hawala");
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByRole("button", { name: /Show/ }).first().click();
  await desk.getByText("Sara", { exact: true }).waitFor();
  await shot(desk, "desk-request", "text=Sara");
  if (await desk.getByRole("button", { name: "Approve" }).first().isEnabled()) throw new Error("FAIL: approval without a check");
  await desk.getByTestId("join-level").first().selectOption("1"); // checked the ID
  await desk.getByRole("button", { name: "Approve" }).first().click();
  await until(async () => (await read(DEP.memberRegistry, "sarrafOf", [C])).toLowerCase() === D.toLowerCase(), "the customer is a member");
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle / 0x…").fill(C);
  await desk.getByPlaceholder("0.00").fill("20");
  await desk.getByRole("button", { name: "Send to customer" }).click();
  await until(async () => (await read(DEP.iouToken, "totalBalanceOf", [C])) === 20_000_000n, "the customer holds 20 USDT of hawala");
  ok((await read(DEP.memberRegistry, "kycLevelOf", [C])) === 1, "added with KYC level 1, in the same step");
  ok(!(await read(DEP.sarrafRegistry, "isCertified", [D])), "the sarraf is not certified");
  const snapshot = await (await fetch(`${BASE}/_indexer/snapshot`)).text();
  ok(!snapshot.toLowerCase().includes(D.toLowerCase()), "the public list does not name it");

  step("its member reads why there are no toman deals yet, and so does the desk");
  const synced = async () => BigInt((await (await fetch(`${BASE}/_indexer/health`)).json()).lastSyncedBlock) >= (await pub.getBlockNumber());
  await until(synced, "the indexer knows the member");
  await new Promise((r) => setTimeout(r, 2_500)); // and its 2-second event cache
  await customer.goto(`${BASE}/sell-toman`);
  await customer.getByText(/^Your sarraf is not certified now/).waitFor();
  await shot(customer, "customer-sell-toman", '[data-testid="sell-method"]');
  await customer.goto(`${BASE}/my-name`);
  await shot(customer, "customer-my-name", '[data-testid="toman-name-not-certified"]');
  await desk.goto(`${BASE}/desk/names`);
  await shot(desk, "desk-names", '[data-testid="names-not-certified"]');

  step("a handle: not one that reads as Dovizir's");
  await customer.goto(`${BASE}/`);
  await customer.getByRole("button", { name: "Keep it off" }).click(); // the home first asks about recovery by the sarraf
  const handle = customer.getByLabel("Handle", { exact: true });
  const hers = `sara-${Date.now().toString(36)}`; // a handle is used once, on this chain's database too
  await customer.getByTestId("move-sarraf").waitFor();
  ok((await customer.getByText("no longer certified").count()) === 0, "the home does not say that a new sarraf lost its certification");
  await handle.fill("dovizir-support");
  await customer.getByText("This name is kept for Dovizir. Choose another.").waitFor();
  ok(await customer.getByRole("button", { name: "Claim handle" }).isDisabled(), "it cannot be claimed");
  await shot(customer, "customer-handle", 'input[maxlength="32"]');
  await handle.fill(hers);
  await customer.getByRole("button", { name: "Claim handle" }).click();
  await customer.getByTestId("my-handle").getByText(`@${hers}`).waitFor();
  console.log("  ✓ another one is hers");

  step("the maintainer names an approver");
  await wallet(DEPLOYER).sendTransaction({ to: APPROVER.address, value: parseEther("1") });
  const admin = await persona(browser, "admin", MAINTAINER);
  const open = async (page) => {
    await page.goto(`${BASE}/admin`);
    const card = page.getByTestId("admin-business");
    const connect = page.getByTestId("admin-browser-wallet");
    await card.or(connect).first().waitFor();
    if (!(await card.isVisible())) await connect.click();
    await card.waitFor();
  };
  await open(admin);
  await admin.getByTestId("admin-approver-new").fill(APPROVER.address);
  await admin.getByTestId("admin-approver-set").click();
  await confirmAction(admin);
  await until(async () => (await read(DEP.sarrafRegistry, "businessApprover")) === APPROVER.address, "approver set");
  await admin.getByTestId("admin-new-gas").fill("50");
  await admin.getByTestId("admin-new-gas-set").click();
  await confirmAction(admin);
  await admin.getByTestId("admin-new-gas-now").getByText(/50 /).waitFor();
  await shot(admin, "admin-maintainer", '[data-testid="admin-business"]');

  step("the maintainer takes a handle away");
  const handles = admin.getByTestId("admin-handle");
  await handles.getByRole("textbox").fill("@nobody-here");
  await handles.getByRole("button").click();
  await admin.getByText("No account has this @handle.").waitFor();
  await handles.getByRole("textbox").fill(`@${hers}`);
  await handles.getByRole("button").click();
  await admin.getByText("Handle removed.").waitFor();
  await customer.goto(`${BASE}/my-name`); // signs in, so the home asks the server for her handle
  await customer.getByTestId("toman-name-not-certified").waitFor();
  await customer.getByRole("link", { name: "Home" }).click();
  await handle.fill(hers);
  await customer.getByRole("button", { name: "Claim handle" }).click();
  await customer.getByText("This handle is taken. Try another.").waitFor();
  console.log("  ✓ it is gone for good");

  step("the approver approves, then withdraws");
  const approver = await persona(browser, "approver", APPROVER);
  await open(approver);
  ok((await approver.getByTestId("admin-new-gas").count()) === 0, "the approver sees only the business check");
  await approver.getByTestId("admin-business-who").fill(D);
  await approver.getByTestId("admin-business-approve").click();
  await confirmAction(approver);
  await until(async () => (await read(DEP.sarrafRegistry, "businessApprovedAt", [D])) > 0n, "approved on chain");
  await approver.getByText(/Last checked on/).waitFor();
  await shot(approver, "approver-approved", '[data-testid="admin-business-withdraw"]');
  await approver.getByTestId("admin-business-reason").fill("The shop has closed");
  await approver.getByTestId("admin-business-withdraw").click();
  await confirmAction(approver);
  await until(async () => (await read(DEP.sarrafRegistry, "approvalEndsAt", [D])) > 0n, "the withdrawal has a date");
  await approver.getByText(/The approval ends on/).waitFor();
  await shot(approver, "approver-withdrawn", '[data-testid="admin-business-state"]');
  await desk.goto(`${BASE}/desk`);
  await shot(desk, "desk-approval-ends", '[data-testid="desk-approval-ends"]');

  if (problems.length) throw new Error(`problems:\n${problems.join("\n")}`);
  console.log("\nE2E NEW SARRAF OK");
} catch (e) {
  for (const [i, c] of browser.contexts().entries()) await c.pages()[0]?.screenshot({ path: `${OUT}/fail-${i}.png`, fullPage: true }).catch(() => {});
  throw e;
} finally {
  await browser.close();
}
