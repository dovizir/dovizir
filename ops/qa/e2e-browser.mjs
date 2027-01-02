#!/usr/bin/env node
// e2e-browser.mjs — the v1 launch flow in a real browser with VIRTUAL PASSKEYS,
// against the live qa site. Every step goes through the app's UI; the only
// tooling is fund.sh (test ETH/USDT for the new desk) and warp.sh (the 7-day
// backing average, the 72-hour recovery delay). Screenshots → $OUT.
// Beyond the money flows it covers: the desk first-run checklist at each state
// and the invite card's link; the courier/notes flag being off; the push toggle
// (degraded, and with a stubbed PushManager); the recovery lifecycle: desk
// withdraw, the member's own SPONSORED veto twice (one budget per request), the
// /admin?tab=ops dashboard checked against the chain, the opt-out re-arm guard
// (#79) and the 72 h execution removing the old key. Any uncaught page error or
// unexpected same-origin 4xx/5xx fails the run (EXPECTED_HTTP allow-list).
//   node ops/qa/e2e-browser.mjs [baseUrl]
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { confirmAction } from "./confirm-action.mjs";
const pwReq = createRequire("/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, parseAbiItem, zeroAddress, keccak256, encodeAbiParameters, toBytes } = vreq("viem");
/** SDK sarrafSlug: what invite links and the desk's pay code carry. */
const sarrafSlug = (a) => `s-${keccak256(toBytes(a.toLowerCase())).slice(2, 14)}`;
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { defineChain } = vreq("viem");

const BASE = process.argv[2] ?? "https://qa.dovizir.com";
const OUT = process.env.OUT ?? "/tmp/claude-1002/-home-dovizir-dovizir/bd4a486f-5bf2-4215-af1d-1b96f330b640/scratchpad/e2e";
const QA = new URL(".", import.meta.url).pathname;
// Target. Default: the qa target (local anvil or Celo Sepolia) from env.sh, like
// every qa script. E2E_TARGET=celo-fork: an anvil FORK of Celo mainnet (chain
// 42220, real Tether), driven by ops/prod/dress-rehearsal.sh, which sets
//   E2E_RPC (the fork, operator side), E2E_DEPLOYMENT (deployments/42220.json),
//   E2E_MAINTAINER_KEYS (a file with MAINTAINER_KEY=<anvil dev key>);
// funding and time travel then go through the fork-only ops/qa/fork/*.sh.
const FORK = process.env.E2E_TARGET === "celo-fork";
const [QA_TARGET, CHAIN_ID, RPC, DEPLOYMENTS] = FORK
  ? ["celo-fork", "42220", process.env.E2E_RPC, null]
  : execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$QA_TARGET $CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (FORK && (!RPC || !process.env.E2E_DEPLOYMENT)) throw new Error("E2E_TARGET=celo-fork needs E2E_RPC and E2E_DEPLOYMENT");
const PUBLIC_CHAIN = !FORK && QA_TARGET !== "anvil"; // real time: no warp, real gas from a faucet
const CELO = FORK || PUBLIC_CHAIN;
const chain = defineChain({ id: Number(CHAIN_ID), name: QA_TARGET, nativeCurrency: { name: "native", symbol: CELO ? "CELO" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const DEP_FILE = FORK ? process.env.E2E_DEPLOYMENT : `${DEPLOYMENTS}/${CHAIN_ID}.json`;
if (FORK) process.env.FORK_RPC ??= RPC; // for ops/qa/fork/*.sh
const TOOLS = FORK ? `${QA}fork/` : QA; // fund.sh / warp.sh
const MAINTAINER_KEYS = process.env.E2E_MAINTAINER_KEYS ?? `${process.env.HOME}/dovizir-qa/${QA_TARGET}/keys.env`;
// Extra chromium flags, e.g. --ignore-certificate-errors-spki-list for a local `tls internal` site.
const CHROMIUM_ARGS = (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean);
mkdirSync(OUT, { recursive: true });
const LOCALE = process.env.E2E_LOCALE ?? "en";
const pub = createPublicClient({ chain, transport: http(RPC) });
const sh = (script, ...args) => execFileSync(`${TOOLS}${script}`, args, { encoding: "utf8" }).trim();
let n = 0;
// ---- privacy: members and shops never see an address or a transaction hash ----
// Checked on every screenshot of a member's page and by privacySweep(): the
// whole DOM (text, links, attributes, QR payloads), full and shortened forms.
const MEMBER_PAGES = new Set(["customer", "tablet", "new-phone", "shop"]);
const pageNames = new Map();
const LEAKS = [/0x[0-9a-fA-F]{40}/, /0x[0-9a-fA-F]{2,}…/];
async function assertNoAddress(page, where) {
  const html = await page.evaluate(() => {
    const copy = document.body.cloneNode(true);
    copy.querySelectorAll("script, style, [data-testid=own-address]").forEach((e) => e.remove());
    // Typed by the person themselves (linking a new phone), not shown by us.
    copy.querySelectorAll("input, textarea").forEach((e) => { e.removeAttribute("value"); e.textContent = ""; });
    return `${location.pathname}${location.search}\n${copy.outerHTML}`;
  });
  for (const re of LEAKS) {
    const hit = html.match(re);
    if (hit) problems.push(`PRIVACY ${where}: "${html.slice(Math.max(0, hit.index - 80), hit.index + 60)}"`);
  }
}
async function privacySweep(page, who) {
  for (const path of ["/", "/pay", "/receive", "/cash-in", "/cash-out", "/redeem", "/rates", "/security", "/recovery", "/orders", "/help", "/help/pay", "/help/lostPhone"]) {
    await page.goto(`${BASE}${path}`);
    await page.locator("main, header").first().waitFor();
    await page.waitForTimeout(1500);
    // With a session, so names, history and codes are on screen.
    const full = page.getByTestId("activity-show-full");
    if (await full.count()) await full.click().then(() => page.waitForTimeout(1500));
    const code = page.getByTestId("receive-locked");
    if (await code.count()) await code.getByRole("button").click().then(() => page.waitForTimeout(2000));
    await assertNoAddress(page, `${who} ${path}`);
  }
  const orders = page.getByTestId("order-row");
  await page.goto(`${BASE}/orders`);
  await orders.first().waitFor({ timeout: 30_000 }).catch(() => {});
  if (await orders.count()) {
    await orders.first().click();
    await page.waitForTimeout(2000);
    await assertNoAddress(page, `${who} order detail`);
  }
  console.log(`  ✓ privacy sweep (${who}): no address or hash on any member screen`);
}
const shot = async (page, name) => { if (MEMBER_PAGES.has(pageNames.get(page))) await assertNoAddress(page, name); const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`; await page.screenshot({ path: f, fullPage: true }); console.log(`  📸 ${f}`); };
const step = (s) => console.log(`\n== ${s}`);

// Console hygiene: ANY uncaught page error, and any same-origin 4xx/5xx that is
// not on this explicit allow-list, fails the run at the end (after every step
// had its say). Each entry: [method, path regexp, status regexp, why].
// Empty on purpose: on the rc1 build the whole flow makes no failing
// same-origin request. Add an entry only with the reason it is expected, e.g.
//   ["GET", /^\/_indexer\/rates\//, /^404$/, "no rate posted yet"],
const EXPECTED_HTTP = [
  ["GET", /\/_indexer\/toman\/rep$/, /^404$/, "how a member learns it is not a representative"],
];
const problems = [];
const origin = new URL(BASE).origin;
function watch(page, name) {
  page.on("console", (m) => { if (m.type() === "error") console.log(`  [${name} console] ${m.text().slice(0, 200)}`); });
  page.on("pageerror", (e) => { console.log(`  [${name} pageerror] ${e.message.slice(0, 160)}`); problems.push(`${name} pageerror: ${e.message.slice(0, 200)}`); });
  page.on("response", (r) => {
    const st = r.status();
    // JSON-RPC errors from the bundler arrive as HTTP 200: log them (a refused
    // sponsorship with a self-pay fallback is legitimate, so they don't fail the run).
    if (st === 200 && r.url().includes("/_bundler/")) {
      r.json().then((j) => {
        const sent = [].concat(r.request().postDataJSON() ?? []);
        [].concat(j).forEach((x, i) => { if (x?.error) console.log(`  [${name} bundler ${sent[i]?.method ?? "?"}] ${String(x.error.message).slice(0, 400)}`); });
      }).catch(() => {});
    }
    if (st < 400) return;
    const u = new URL(r.url());
    const what = `${r.request().method()} ${u.pathname} → ${st}`;
    if (u.origin !== origin) return console.log(`  [${name} ${st} (cross-origin)] ${r.url().slice(0, 160)}`);
    const ok = EXPECTED_HTTP.find(([m, path, code]) => m === r.request().method() && path.test(u.pathname) && code.test(String(st)));
    if (!ok) problems.push(`${name}: ${what}`);
    r.text().catch(() => "").then((b) => console.log(`  [${name} ${ok ? "expected " : ""}${st}] ${what}${ok ? ` (${ok[3]})` : ""} ${b.slice(0, 200)}`));
  });
}

const personas = new Map(); // name -> { page, cdp, authenticatorId }
const postponeWords = (page) =>
  page.addLocatorHandler(page.getByTestId("words-step"), (d) => d.getByRole("button", { name: /^(Later|بعداً)$/ }).click());
/**
 * E2E_PERSONA_DUMP=<file>: at the end of a good run, write each passkey
 * persona's virtual-authenticator credentials and storage state (mode 600), so
 * ops/qa/ui-sweep.mjs can sign back in as them on a HOLD=1 rehearsal stack.
 * Fork/qa throwaway accounts only; never set it against a real deployment.
 */
async function dumpPersonas(extra) {
  const file = process.env.E2E_PERSONA_DUMP;
  if (!file) return;
  const out = { base: BASE, deployment: DEP_FILE, ...extra, personas: {} };
  for (const [name, { page, cdp, authenticatorId }] of personas) {
    const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
    out.personas[name] = { credentials, storage: await page.context().storageState({ indexedDB: true }) };
  }
  writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  console.log(`  ✓ personas dumped for the UI sweep (${[...personas.keys()].join(", ")})`);
}
async function persona(browser, name, opts = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await context.addInitScript((loc) => { try { localStorage.setItem("dovizir.locale", loc); } catch {} }, LOCALE);
  if (opts.clipboard) await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await context.newPage();
  watch(page, name);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  personas.set(name, { page, cdp, authenticatorId });
  // The registration step (12 words) can be postponed; do so wherever it blocks another action.
  // (The desk writes them; the first customer postpones explicitly in step 4, then gets the handler too.)
  if (name !== "desk" && name !== "desk2" && name !== "customer") await postponeWords(page);
  pageNames.set(page, name);
  page.setDefaultTimeout(60_000);
  return page;
}
async function accountOf(page) {
  const cred = JSON.parse(await page.evaluate(() => localStorage.getItem("dovizir.passkey.credential")));
  const dep = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const acct = await toCoinbaseSmartAccount({ client: pub, owners: [toWebAuthnAccount({ credential: cred }), dep.recoveryModule], version: "1.1" });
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

// The maintainer is a browser/hardware wallet, not a passkey: an injected
// EIP-1193 provider backed by the TESTNET maintainer key from qa's keys.env
// (never printed). Signing happens in Node; reads go straight to the RPC.
async function maintainerPage(browser) {
  const { privateKeyToAccount } = vreq("viem/accounts");
  const key = execFileSync("bash", ["-c", `source "${MAINTAINER_KEYS}" && printf %s "$MAINTAINER_KEY"`], { encoding: "utf8" });
  const acct = privateKeyToAccount(key);
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
  await context.addInitScript((loc) => { try { localStorage.setItem("dovizir.locale", loc); } catch {} }, LOCALE);
  const page = await context.newPage();
  watch(page, "maintainer");
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [acct.address];
    if (method === "eth_chainId") return "0x" + Number(CHAIN_ID).toString(16);
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return acct.signMessage({ message: { raw: params[0] } });
    // The fork rehearsal pins Celo's 200 gwei base fee, but anvil prices an
    // unlocked account's transaction from its own decayed one: it would sit
    // unmined. A real wallet prices its own.
    if (method === "eth_sendTransaction") params = [{ ...params[0], maxFeePerGas: "0x746a528800", maxPriorityFeePerGas: "0x3b9aca00" }];
    const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
  await page.addInitScript(() => {
    const ls = {};
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []),
      on: (e, f) => { (ls[e] ??= []).push(f); }, removeListener: (e, f) => { ls[e] = (ls[e] ?? []).filter((x) => x !== f); } };
  });
  page.setDefaultTimeout(60_000);
  return page;
}

// ---- account-takeover defences: helpers -------------------------------
const messages = (loc) => JSON.parse(readFileSync(new URL(`../../apps/spa/src/messages/${loc}.json`, import.meta.url), "utf8"));
/**
 * A 360px screenshot in fa and en (the run's locale last, so the page is left
 * in it): `open` brings the screen up again after each reload. No horizontal
 * scroll, in the page or in an open dialog.
 */
async function shots360(page, name, open) {
  const was = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 780 });
  for (const loc of ["fa", "en"].filter((l) => l !== LOCALE).concat(LOCALE)) {
    await page.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
    await open(loc);
    await page.waitForTimeout(1000); // fonts
    const wide = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, ...[...document.querySelectorAll("dialog[open]")].map((d) => d.scrollWidth)));
    if (wide > 360) throw new Error(`${name} (${loc}): horizontal scroll, ${wide}px`);
    await shot(page, `${name}-360-${loc}`);
  }
  await page.setViewportSize(was);
}
/** Past the alerts step that follows "Turn on recovery". */
async function passAlerts(page) {
  const alerts = page.getByTestId("recovery-alerts");
  await alerts.waitFor({ timeout: 120_000 });
  await alerts.getByRole("button", { name: /^(Done|Continue without alerts)$/ }).click();
  await alerts.waitFor({ state: "detached" });
}
/** The desk's registration step: read the 12 words, confirm three, save. */
async function writeWords(page) {
  await page.getByTestId("words-step").getByRole("button", { name: "Write down my 12 words" }).click();
  const dialog = page.getByTestId("words-setup");
  const words = (await dialog.locator("[data-word]").allTextContents()).map((w) => w.trim());
  await dialog.getByRole("button", { name: "I wrote them down" }).click();
  for (const input of await dialog.locator("[data-testid^=word-check-]").all())
    await input.fill(words[Number((await input.getAttribute("data-testid")).split("-").pop()) - 1]);
  await dialog.getByRole("button", { name: "Turn on recovery words" }).click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
}
/** /recovery, with the device list open (the spare-device card). */
async function openRecovery(page, query = "") {
  await page.goto(`${BASE}/recovery${query}`);
  await page.getByTestId("spare-manage").click();
}
/** /recovery: the switch opens the consent screen; only its own button turns recovery on. */
async function turnOnRecovery(page) {
  await page.getByTestId("recovery-choice").getByRole("button", { name: "Turn on recovery by my sarraf" }).click();
  await page.getByTestId("recovery-consent").getByRole("button", { name: "Turn on recovery" }).click();
  await passAlerts(page);
}
/** Pay now, then the confirmation every payment goes through. */
async function payNow(page) {
  await page.getByRole("button", { name: "Pay now" }).click();
  const confirm = page.getByTestId("confirm-payment");
  await confirm.getByRole("button", { name: /^(Confirm payment|Pay this new account anyway)$/ }).click();
}

// The desk's first-run checklist (data-step / data-status on each row). Its
// reads refetch every 30-60 s, so poll, reloading now and then.
async function expectChecklist(page, want, label, timeoutMs = 120_000) {
  if (!/^\/desk\/?$/.test(new URL(page.url()).pathname)) await page.goto(`${BASE}/desk`);
  const t0 = Date.now();
  let got = {};
  for (let i = 1; ; i++) {
    got = await page.$$eval("[data-testid=desk-checklist] li[data-step]",
      (els) => Object.fromEntries(els.map((e) => [e.dataset.step, e.dataset.status]))).catch(() => ({}));
    if (Object.entries(want).every(([k, v]) => got[k] === v)) break;
    if (Date.now() - t0 > timeoutMs) throw new Error(`checklist ${label}: want ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    await page.waitForTimeout(2000);
    if (i % 8 === 0) await page.reload();
  }
  console.log(`  ✓ checklist ${label}: ${Object.entries(got).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  return got;
}

/** Load the home, wait for the app to ask the recovery history, and expect no prompt. */
async function homeWithoutRecoveryPrompt(page) {
  const asked = page.waitForResponse((res) => res.url().includes("/recovery/history/"));
  await page.goto(`${BASE}/`);
  await asked;
  await page.waitForTimeout(2000);
  if (await page.getByTestId("recovery-prompt").count()) throw new Error("recovery prompt shown where it must not be");
}

const DONE = Symbol("done"); // a public chain ends the run early, successfully
/** The verdict: a run with any unexpected page error / HTTP error fails. */
function finish(ok, note = "") {
  if (problems.length) {
    console.log(`\nCONSOLE HYGIENE: ${problems.length} unexpected problem(s):`);
    for (const p of problems) console.log(`  ✗ ${p}`);
    ok = false;
  } else console.log(`\n  ✓ console hygiene: no uncaught page error, no unexpected same-origin 4xx/5xx (${EXPECTED_HTTP.length} allow-listed patterns)`);
  console.log(ok ? `\nBROWSER E2E OK${note ? ` (${note})` : ""}` : "\nBROWSER E2E FAILED");
  process.exitCode = ok ? 0 : 1;
}
const browser = await chromium.launch({ args: CHROMIUM_ARGS });
try {
  step("1. a new sarraf signs up THROUGH THE DESK (passkey account)");
  const desk = await persona(browser, "desk", { clipboard: true });
  const deskAddr = await createWallet(desk, "/welcome", "Continue without an invite");
  console.log(`  desk account ${deskAddr}`);
  await expectChecklist(desk, { account: "done", gas: "todo", backing: "todo", certified: "locked", rates: "todo", invite: "todo", member: "locked" }, "new desk, no CELO");
  // The floor is a fixed amount (5,000 unless changed): deposit well above it.
  const DEP = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const floor0 = await pub.readContract({ address: DEP.sarrafRegistry, abi: [{ type: "function", name: "floor", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }], functionName: "floor" });
  const depositUsdt = Math.max(50_000, Math.ceil((Number(floor0) / 1e6) * 1.5 / 1000) * 1000 + 1000);
  console.log(`  floor now ${Number(floor0) / 1e6} → depositing ${depositUsdt}`);
  // USDT only: the desk never holds the network's coin. Its first op swaps 5
  // USDT into its own network-fee tank.
  console.log("  " + sh("fund.sh", deskAddr, "0", String(depositUsdt + 10_000)));
  await desk.goto(`${BASE}/desk`);
  await desk.getByText("Become a sarraf").waitFor();
  await desk.getByTestId("tank-add").click();
  await desk.getByTestId("tank-status").waitFor({ timeout: 120_000 });
  const tankOf = () => pub.readContract({ address: DEP.paymaster, abi: [{ type: "function", name: "tankOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "tankOf", args: [deskAddr] });
  const tank0 = await tankOf();
  if (tank0 === 0n) throw new Error(`top-up did not fill the tank: ${await desk.getByTestId("tank-status").innerText()}`);
  if ((await pub.getBalance({ address: deskAddr })) !== 0n) throw new Error("the desk account holds the network's coin");
  console.log(`  ✓ tank filled from USDT: ${Number(tank0) / 1e18} ${chain.nativeCurrency.symbol}`);
  await shot(desk, "desk-tank-filled");
  await expectChecklist(desk, { account: "done", gas: "done", words: "todo", backing: "todo", certified: "locked" }, "network-fee balance filled");
  await desk.reload();
  await writeWords(desk);
  await expectChecklist(desk, { words: "done", backing: "todo" }, "recovery words written");
  await desk.getByPlaceholder("0.00").first().fill(String(depositUsdt));
  await shot(desk, "desk-become-sarraf");
  await desk.getByRole("button", { name: "Deposit USDT" }).click();
  await desk.waitForFunction(() => !document.body.innerText.includes("Waiting") , null, { timeout: 120_000 }).catch(() => {});
  for (let i = 0; i < 60; i++) {
    const backing = await pub.readContract({ address: JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" })).reservePool,
      abi: [{ type: "function", name: "backingOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "backingOf", args: [deskAddr] });
    if (backing >= BigInt(depositUsdt) * 999_000n) { // less the 0.1% deposit charge
      const spent = tank0 - (await tankOf());
      console.log(`  ✓ backing on-chain: ${backing / 1_000_000n} USDT (network fees from the desk's own tank: ${Number(spent) / 1e18} ${chain.nativeCurrency.symbol})`);
      break;
    }
    if (i === 59) throw new Error("deposit never landed");
    await desk.waitForTimeout(2000);
  }
  await expectChecklist(desk, { backing: "done", certified: "waiting" }, "backing deposited, average climbing"); // member: open or locked, as the network-fee balance allows
  console.log("  " + sh("warp.sh", "twab")); // 7 days warped on anvil and the Celo fork; Celo Sepolia's 15-min window is waited out
  await desk.reload();
  await expectChecklist(desk, { backing: "done", certified: "waiting" }, "average reached, business not checked");
  sh("approve-business.sh", deskAddr); // the business check, done by hand in real life
  await desk.reload();
  await expectChecklist(desk, { backing: "done", certified: "todo" }, "business approved: tap Evaluate");
  await desk.getByRole("button", { name: "Evaluate" }).click();
  await desk.getByText("Certified", { exact: true }).first().waitFor({ timeout: 120_000 });
  await shot(desk, "desk-certified");
  await expectChecklist(desk, { account: "done", gas: "done", backing: "done", certified: "done", rates: "todo", invite: "todo", member: "todo" }, "certified");

  step("1b. the desk's invite card: copy the link (ticks the checklist)");
  await desk.goto(`${BASE}/desk/members`);
  const inviteCard = desk.getByTestId("desk-invite");
  await inviteCard.waitFor();
  const inviteUrl = (await inviteCard.locator("p.font-mono").textContent()).trim();
  if (inviteUrl !== `${origin}/welcome?sarraf=${sarrafSlug(deskAddr)}`) throw new Error(`invite link ${inviteUrl}`);
  await inviteCard.getByRole("button", { name: "Copy link" }).click();
  await inviteCard.getByRole("button", { name: "Copied" }).waitFor();
  const clip = await desk.evaluate(() => navigator.clipboard.readText()).catch((e) => `(unreadable: ${e.message})`);
  if (clip !== inviteUrl) throw new Error(`clipboard holds ${clip}, not the invite link`);
  console.log(`  ✓ invite link copied: ${inviteUrl}`);
  await expectChecklist(desk, { invite: "done", member: "todo" }, "invite shared");

  step("2. a customer opens the invite card's link and creates a passkey wallet");
  const cust = await persona(browser, "customer");
  const inv = new URL(inviteUrl); // the link exactly as the desk's invite card gave it
  await shots360(cust, "welcome-invite", async () => { await cust.goto(`${BASE}${inv.pathname}${inv.search}`); await cust.getByTestId("locale-ready").or(cust.locator("main ul li")).first().waitFor(); });
  const custAddr = await createWallet(cust, inv.pathname + inv.search, "Join with this sarraf");
  console.log(`  customer account ${custAddr}`);
  await cust.getByText("Ask your sarraf to approve you").waitFor();
  await cust.getByLabel(/Your name/).fill("Sara Karimi");
  await cust.getByRole("button", { name: "Send request" }).click();
  await cust.getByText(/Request sent/).waitFor();
  // The newcomer's check code, which the desk must see on the request it approves.
  const joinCode = (await cust.getByTestId("my-check-code").textContent()).trim();
  await shots360(cust, "awaiting-approval", async () => { await cust.goto(`${BASE}/`); await cust.getByTestId("my-check-code").waitFor(); });
  await cust.getByRole("button", { name: "Show my code" }).click();
  const awaitPayload = await cust.getByTestId("await-qr").locator("[data-payload]").getAttribute("data-payload");
  if (!/^~[A-Za-z0-9_-]{22}$/.test(awaitPayload)) throw new Error(`the awaiting QR carries ${awaitPayload}`);
  await shot(cust, "customer-awaiting-approval");

  step("3. a compromised indexer swaps the address: the desk refuses; then it approves the real request (ID checked)");
  const EVIL = "0x000000000000000000000000000000000000bad1";
  await desk.route("**/members/queue", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { requests: body.requests.map((q) => ({ ...q, account: EVIL })) } });
  });
  await shots360(desk, "desk-join-unverified", async (loc) => {
    await desk.goto(`${BASE}/desk/members`);
    await desk.getByRole("button", { name: messages(loc).v1d.showRequests }).click();
    await desk.getByTestId("join-unverified").waitFor();
    await desk.getByTestId("join-unverified").scrollIntoViewIfNeeded();
    if (await desk.getByRole("button", { name: messages(loc).v1d.approve }).first().isEnabled()) throw new Error("a swapped address can be approved");
  });
  console.log("  ✓ swapped address: signature check fails, Approve is disabled");
  await desk.unroute("**/members/queue");
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByRole("button", { name: /Show requests|Show/ }).first().click();
  await desk.getByText("Sara Karimi").waitFor();
  const deskSees = (await desk.getByTestId("join-code").textContent()).trim();
  if (deskSees !== joinCode) throw new Error(`check codes differ: desk ${deskSees}, customer ${joinCode}`);
  console.log("  ✓ the desk and the newcomer see the same check code");
  await desk.getByTestId("join-level").first().selectOption("1"); // checked the ID
  await shot(desk, "desk-join-queue");
  await desk.getByRole("button", { name: "Approve" }).first().click();
  await desk.getByText("Sara Karimi").waitFor({ state: "detached", timeout: 120_000 });
  console.log("  ✓ approved");
  await expectChecklist(desk, { member: "done", rates: "todo" }, "first member approved");

  step("4. the approved customer is ASKED about recovery (nothing was switched on), turns it on, then claims a handle");
  const DEP4 = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const recoverer4 = () => pub.readContract({ address: DEP4.recoveryModule, abi: [{ type: "function", name: "recovererOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "address" }] }], functionName: "recovererOf", args: [custAddr] });
  const consent = cust.getByTestId("recovery-consent");
  await cust.goto(`${BASE}/`);
  await cust.getByTestId("words-step").getByRole("button", { name: "Later" }).click({ timeout: 90_000 });
  await cust.getByTestId("words-banner").waitFor();
  await postponeWords(cust);
  await shots360(cust, "recovery-consent", async () => {
    await cust.goto(`${BASE}/`);
    await consent.waitFor({ timeout: 90_000 });
  });
  if ((await recoverer4()) !== zeroAddress) throw new Error("recovery was switched on without a choice");
  await consent.getByRole("button", { name: "Turn on recovery" }).click();
  await cust.getByTestId("recovery-alerts").waitFor({ timeout: 120_000 });
  await shot(cust, "recovery-alerts");
  await passAlerts(cust);
  if ((await recoverer4()).toLowerCase() !== deskAddr.toLowerCase()) throw new Error("consent did not reach the chain");
  console.log("  ✓ recovery on only after the member's own choice");
  await cust.goto(`${BASE}/`);
  await cust.getByText("Choose your @handle").waitFor({ timeout: 60_000 });
  const handle = `shop-${custAddr.slice(2, 7).toLowerCase()}`;
  await cust.getByLabel("Handle").fill(handle);
  await cust.getByRole("button", { name: "Claim handle" }).click();
  await cust.getByText(`@${handle}`).first().waitFor({ timeout: 120_000 });
  await shot(cust, "customer-handle");

  step("5. counter cash-in: the desk issues 150 USDT to @handle");
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByPlaceholder("@handle / 0x…").fill(`@${handle}`);
  await desk.getByPlaceholder("0.00").fill("9000000");
  await desk.getByTestId("counter-short").waitFor();
  if (!(await desk.getByRole("button", { name: "Send to customer" }).isDisabled())) throw new Error("can send more than the desk holds");
  await shot(desk, "desk-counter-short");
  await desk.getByPlaceholder("0.00").fill("150");
  await desk.getByTestId("counter-short").waitFor({ state: "detached" });
  await desk.getByRole("button", { name: "Send to customer" }).click();
  for (let i = 0; ; i++) { // a live chain takes seconds: wait for the issuance on-chain
    const d = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
    const b = await pub.readContract({ address: d.iouToken, abi: [{ type: "function", name: "totalBalanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "totalBalanceOf", args: [custAddr] });
    if (b >= 150_000_000n) break;
    if (i > 60) throw new Error("cash-in never landed");
    await desk.waitForTimeout(2000);
  }
  await shot(desk, "desk-counter-issue");

  step("6. the customer sees the balance and pays 20 USDT back to the desk (cash-out)");
  // The link on the desk's own pay code: its slug, not its address.
  const deskPay = sarrafSlug(deskAddr);
  // The number on the desk's own phone, to compare with the customer's confirmation.
  await desk.goto(`${BASE}/desk/counter`);
  const deskQr = await desk.getByTestId("desk-pay-code").locator("[data-payload]").getAttribute("data-payload");
  if (deskQr !== `${origin}/pay?to=${deskPay}`) throw new Error(`desk pay code carries ${deskQr}`);
  const deskCode = (await desk.getByTestId("desk-check-code").textContent()).trim();
  await cust.goto(`${BASE}/pay?to=${deskPay}&amount=20`);
  await shot(cust, "customer-pay");
  await shots360(cust, "confirm-payment", async (loc) => {
    await cust.goto(`${BASE}/pay?to=${deskPay}&amount=20`);
    await cust.getByRole("button", { name: messages(loc).v1c.payNow }).click();
    await cust.getByTestId("first-time").waitFor();
    const code = (await cust.getByTestId("confirm-code").textContent()).trim();
    // Persian screens show Persian digits; the number is the desk's own.
    if (!/^([0-9]{3} [0-9]{3}|[۰-۹]{3} [۰-۹]{3})$/.test(code)) throw new Error(`confirmation code ${code}`);
    const ascii = code.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
    if (ascii !== deskCode) throw new Error(`check codes differ: desk phone ${deskCode}, customer ${code}`);
    await cust.getByTestId("confirm-sarraf").waitFor();
  });
  console.log("  ✓ a pay link stops at the confirmation: sarraf, check code, first time; no address");
  await cust.goto(`${BASE}/pay?to=${deskPay}&amount=20`);
  await payNow(cust);
  await cust.getByText("Paid").first().waitFor({ timeout: 120_000 });
  await shot(cust, "customer-paid");

  step("7. checks on-chain");
  const dep = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
  const r = (address, sig, args) => pub.readContract({ address, abi: [{ type: "function", name: sig[0], stateMutability: "view", inputs: sig[1].map((t) => ({ type: t })), outputs: [{ type: sig[2] }] }], functionName: sig[0], args });
  const bal = await r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [custAddr]);
  const rec = await r(dep.recoveryModule, ["recovererOf", ["address"], "address"], [custAddr]);

  const eth = await pub.getBalance({ address: custAddr });
  console.log(`  customer balance ${Number(bal) / 1e6} USDT (expect 130), recoverer ${rec}, customer ETH ${eth}`);
  const ok = bal === 130_000_000n && rec.toLowerCase() === deskAddr.toLowerCase() && eth === 0n;
  const modOwner = await r(custAddr, ["isOwnerAddress", ["address"], "bool"], [dep.recoveryModule]);
  console.log(`  RecoveryModule is an owner of the customer account: ${modOwner}`);
  if (!ok || !modOwner) throw new Error("on-chain state after step 6 is wrong");

  step("7b. desk posts rates in toman (rial is signed) → the customer sees the toman balance; cash surfaces default to own sarraf");
  await desk.goto(`${BASE}/desk/rates`);
  // Typed in TOMAN (one with Persian digits); what is signed and stored is RIAL (×10).
  await desk.getByLabel(/Buy rate \(Toman/).fill("100000");
  await desk.getByLabel(/Sell rate \(Toman/).fill("۱۰۲۰۰۰");
  await desk.getByLabel(/^Min /).fill("1").catch(() => {});
  await desk.getByLabel(/^Max /).fill("2000").catch(() => {});
  await desk.getByTestId("sign-confirm").getByText("buy 1 USDT for 100,000 Toman, sell 1 USDT for 102,000 Toman").waitFor();
  await shot(desk, "desk-rates-confirm");
  await desk.getByRole("button", { name: "Sign & publish" }).click();
  await desk.getByText(/Published/).first().waitFor({ timeout: 60_000 });
  const posted = await (await fetch(`${BASE}/_indexer/rates/${deskAddr}/IRR`)).json();
  if (posted.buyRate !== "1000000" || posted.sellRate !== "1020000") throw new Error(`signed rates are not rial ×10 of the typed toman: ${posted.buyRate} / ${posted.sellRate}`);
  console.log("  ✓ typed 102,000 toman → 1020000 rial signed and stored");
  // Every screen that shows a toman amount, at 360px in fa and en.
  await shots360(desk, "toman-desk-rates", async () => {
    await desk.goto(`${BASE}/desk/rates`);
    await desk.locator("input[inputmode=numeric]").nth(0).fill("100000");
    await desk.locator("input[inputmode=numeric]").nth(1).fill("102000");
    await desk.getByTestId("sign-confirm").waitFor();
  });
  await expectChecklist(desk, { account: "done", gas: "done", backing: "done", certified: "done", rates: "done", invite: "done", member: "done" }, "rates posted: COMPLETE");
  await desk.getByTestId("desk-checklist").getByText("All done. Your desk is ready for customers.").waitFor();
  await desk.getByTestId("desk-checklist").getByText("8 of 8 done").waitFor();
  await shot(desk, "desk-checklist-complete");
  await cust.goto(`${BASE}/`);
  await cust.getByTestId("balance-irr").waitFor({ timeout: 60_000 });
  const balanceLine = (await cust.getByTestId("balance-irr").textContent()).trim();
  if (!balanceLine.includes("Toman")) throw new Error(`balance equivalent has no unit: ${balanceLine}`);
  console.log(`  ✓ toman balance: ${balanceLine}`);
  // Recent activity lists the cash-in and the payment (served by the indexer).
  await cust.getByText("Received", { exact: true }).first().waitFor({ timeout: 60_000 });
  await cust.getByText("Sent", { exact: true }).first().waitFor({ timeout: 60_000 });
  console.log("  ✓ recent activity lists the cash-in (Received) and the payment (Sent)");
  await shot(cust, "customer-balance-irr");
  await cust.goto(`${BASE}/cash-in`);
  await cust.locator("[data-testid=ramp-sarraf][data-source=own]").waitFor();
  await cust.goto(`${BASE}/cash-out`);
  await cust.locator("#cashout-amount").fill("100");
  await cust.getByTestId("cashout-fee").filter({ hasText: "0.2" }).waitFor();
  await cust.getByTestId("cashout-net").filter({ hasText: "99.8" }).waitFor();
  await shot(cust, "customer-cashout-fee");
  console.log("  ✓ cash-in/out default to own sarraf; cash-out shows fee 0.20 / net 99.80 on 100");
  await shots360(cust, "toman-home", async () => { await cust.goto(`${BASE}/`); await cust.getByTestId("balance-irr").waitFor(); });
  await shots360(cust, "toman-rates-board", async () => { await cust.goto(`${BASE}/rates`); await cust.locator("main li bdi").first().waitFor(); });
  for (const dir of ["in", "out"]) {
    await shots360(cust, `toman-cash-${dir}-indicative`, async () => {
      await cust.goto(`${BASE}/cash-${dir}`);
      await cust.locator(`#cash${dir}-amount`).fill("50");
      await cust.getByText(/Toman|تومان/).first().waitFor();
    });
  }

  await cust.goto(`${BASE}/receive`);
  const receiveQr = await cust.locator("[data-payload]").first().getAttribute("data-payload");
  if (receiveQr !== `${origin}/pay?to=%40${handle}`) throw new Error(`receive QR carries ${receiveQr}`);
  // Payers compare the server's code: the join code would let them find the address.
  const payCode = (await cust.getByTestId("my-check-code").textContent()).trim();
  if (!/^[0-9]{3} [0-9]{3}$/.test(payCode) || payCode === joinCode) throw new Error(`Receive shows ${payCode}`);
  await shots360(cust, "receive", async () => { await cust.goto(`${BASE}/receive`); await cust.getByTestId("my-check-code").waitFor(); });
  await privacySweep(cust, "customer");
  await shots360(cust, "home-activity", async () => {
    await cust.goto(`${BASE}/`);
    await cust.getByTestId("activity-show-full").click();
    await cust.getByTestId("activity-party").first().waitFor();
  });
  await shots360(cust, "security", async () => { await cust.goto(`${BASE}/recovery`); await cust.getByTestId("own-address").waitFor(); });

  step("7c. the desk redeems the 20 paid back: supply −20, fee 0.04");
  const R2 = (sig, args) => r(dep.reservePool, sig, args);
  const out0 = await R2(["outstandingOf", ["address"], "uint256"], [deskAddr]);
  await desk.goto(`${BASE}/desk/counter`);
  await desk.getByTestId("desk-pay-code").waitFor();
  await desk.getByTestId("desk-redeem-amount").fill("20");
  await desk.getByTestId("desk-redeem-fee").filter({ hasText: "0.04" }).waitFor();
  await shot(desk, "desk-redeem-quote");
  await desk.getByRole("button", { name: /Redeem 20/ }).click();
  for (let i = 0; ; i++) {
    const out1 = await R2(["outstandingOf", ["address"], "uint256"], [deskAddr]);
    if (out0 - out1 === 20_000_000n) { console.log(`  ✓ hawala supply ${Number(out0) / 1e6} → ${Number(out1) / 1e6}`); break; }
    if (i > 60) throw new Error(`desk redeem never landed (outstanding ${out1})`);
    await desk.waitForTimeout(2000);
  }
  await desk.goto(`${BASE}/desk/ledger`);
  await desk.locator("[data-testid=ledger-history] li[data-kind=redeem]").first().waitFor({ timeout: 90_000 });
  await shot(desk, "desk-ledger");
  console.log("  ✓ ledger lists the redeem");
  await desk.goto(`${BASE}/desk`);
  await desk.getByTestId("desk-with-customers").waitFor();
  await desk.getByTestId("desk-deposit-amount").waitFor(); // a certified desk can add hawala
  await shot(desk, "desk-dashboard-hawala");

  step("7d. the desk raises the customer's KYC level to 2");
  await desk.goto(`${BASE}/desk/members`);
  const row = desk.locator(`[data-testid=member-kyc-row][data-member="${custAddr.toLowerCase()}"]`);
  await row.waitFor({ timeout: 60_000 });
  await row.locator("select").selectOption("2");
  await row.getByRole("button", { name: "Set level" }).click();
  for (let i = 0; ; i++) {
    const tier = await r(dep.kycRegistry, ["tierOf", ["address"], "uint8"], [custAddr]);
    if (Number(tier) === 2) { console.log("  ✓ KycRegistry.tierOf(customer) = 2"); break; }
    if (i > 60) throw new Error(`KYC level never set (tier ${tier})`);
    await desk.waitForTimeout(2000);
  }

  step("7e. admin: every sarraf is listed by the indexer");
  const list = await (await fetch(`${BASE}/_indexer/admin/sarrafs`)).json();
  const rows = Array.isArray(list) ? list : (list.sarrafs ?? list.rows ?? []);
  const mine = rows.find((x) => String(x.address ?? x.sarraf ?? "").toLowerCase() === deskAddr.toLowerCase());
  if (!mine) throw new Error(`certified desk missing from /admin/sarrafs (${rows.length} rows)`);
  console.log(`  ✓ /admin/sarrafs lists ${rows.length} sarrafs, including this desk`);

  step("7f. remote cash-in by bank transfer: quote → accept → desk bank → receipt → desk confirms & issues");
  const balOf = (a) => r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [a]);
  const before = await balOf(custAddr);
  await cust.goto(`${BASE}/cash-in`);
  await cust.locator("#cashin-amount").fill("50");
  await cust.getByRole("button", { name: "Request firm quote" }).click();
  await desk.goto(`${BASE}/desk/rfq`);
  await shots360(desk, "toman-desk-rfq", async () => { await desk.goto(`${BASE}/desk/rfq`); await desk.getByTestId("sign-confirm").first().waitFor(); });
  await desk.getByRole("button", { name: "Sign & send quote" }).first().click({ timeout: 90_000 });
  // "Quote sent" flashes only until the inbox refetch moves the RFQ to Quoted: wait on the customer instead.
  await cust.getByRole("button", { name: "Accept quote" }).click({ timeout: 90_000 });
  await desk.goto(`${BASE}/desk/orders`);
  await desk.getByPlaceholder("Bank / card number, account name").first().fill("Bank Melli · 6037 9911 2233 4455 · Golestan Exchange", { timeout: 90_000 });
  await desk.getByRole("button", { name: "Share details" }).first().click();
  await cust.getByText(/6037 9911 2233 4455/).first().waitFor({ timeout: 90_000 });
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await cust.locator("input[type=file]").first().setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: PNG });
  await cust.getByText(/Receipt uploaded/).first().waitFor({ timeout: 90_000 });
  await shot(cust, "customer-cashin-receipt");
  await desk.reload();
  await desk.getByRole("button", { name: "Confirm & send" }).first().waitFor({ timeout: 90_000 });
  await shot(desk, "desk-orders-confirm-send");
  await desk.getByRole("button", { name: "Confirm & send" }).first().click({ timeout: 90_000 });
  for (let i = 0; ; i++) {
    const now = await balOf(custAddr);
    if (now - before === 50_000_000n) { console.log(`  ✓ remote cash-in settled on-chain: ${Number(before) / 1e6} → ${Number(now) / 1e6}`); break; }
    if (i > 60) throw new Error(`remote cash-in never issued (balance ${now})`);
    await desk.waitForTimeout(2000);
  }
  await cust.getByText(/credited to your wallet/).first().waitFor({ timeout: 90_000 });
  await shot(cust, "customer-cashin-settled");
  await shot(desk, "desk-orders-settled");

  step("7f2. remote cash-out by card: quote (priced on the net) → accept → customer sends on-chain → desk pays & uploads receipt");
  const digits = (t) => Number(String(t).replace(/[^0-9]/g, ""));
  const beforeOut = await balOf(custAddr);
  await cust.goto(`${BASE}/cash-out`);
  await cust.locator("#cashout-amount").fill("30");
  const indicative = digits(await cust.getByText(/^Indicative: ~/).first().textContent({ timeout: 60_000 }));
  await cust.locator("#cashout-bank").fill("6037 9911 0000 1234 · Sara Ahmadi");
  await cust.getByRole("button", { name: "Request firm quote" }).click();
  await desk.goto(`${BASE}/desk/rfq`);
  await desk.getByRole("button", { name: "Sign & send quote" }).first().click({ timeout: 90_000 });
  // "Quote sent" flashes only until the inbox refetch moves the RFQ to Quoted: wait on the customer instead.
  await cust.getByRole("button", { name: "Accept quote" }).waitFor({ timeout: 90_000 });
  const firm = digits(await cust.getByText("You receive").locator("xpath=following-sibling::span").first().textContent());
  if (firm !== indicative) throw new Error(`desk quote ${firm} ≠ customer's net indicative ${indicative}`);
  console.log(`  ✓ desk's suggested quote = the customer's net figure (${firm} Toman, after the redeem fee)`);
  await shot(cust, "customer-cashout-quote");
  await cust.getByRole("button", { name: "Accept quote" }).click();
  await cust.getByRole("button", { name: "Send USDT on-chain" }).click({ timeout: 90_000 });
  await cust.getByText(/Sent — waiting for the sarraf/).first().waitFor({ timeout: 120_000 });
  for (let i = 0; ; i++) {
    const now = await balOf(custAddr);
    if (beforeOut - now === 30_000_000n) { console.log(`  ✓ customer sent 30 on-chain: ${Number(beforeOut) / 1e6} → ${Number(now) / 1e6}`); break; }
    if (i > 60) throw new Error(`cash-out send never landed (balance ${now})`);
    await cust.waitForTimeout(2000);
  }
  await desk.goto(`${BASE}/desk/orders`);
  await desk.getByRole("button", { name: "Confirm payout receipt" }).first().waitFor({ timeout: 90_000 });
  await desk.getByText(/6037 9911 0000 1234/).first().waitFor();
  await desk.locator("input[type=file]").first().setInputFiles({ name: "payout.png", mimeType: "image/png", buffer: PNG });
  await cust.getByText(/Done — the sarraf paid your account/).first().waitFor({ timeout: 90_000 });
  await desk.reload();
  await desk.getByText(/6037 9911 0000 1234/).first().waitFor();
  if (await desk.getByRole("button", { name: "Confirm payout receipt" }).count()) throw new Error("desk still sees the cash-out as open");
  console.log("  ✓ remote cash-out SETTLED (payout receipt on file)");
  await shot(cust, "customer-cashout-settled");
  await shot(desk, "desk-cashout-settled");
  await shots360(desk, "toman-desk-orders", async () => { await desk.goto(`${BASE}/desk/orders`); await desk.getByText(/Toman|تومان/).first().waitFor(); });
  await shots360(cust, "toman-my-orders", async () => { await cust.goto(`${BASE}/orders`); await cust.getByTestId("order-row").first().waitFor(); });
  await shots360(cust, "toman-order-detail", async () => {
    await cust.goto(`${BASE}/orders`);
    await cust.getByTestId("order-row").first().click();
    await cust.getByText(/Toman|تومان/).first().waitFor();
  });

  step("7g. admin: the maintainer (browser wallet) sees every sarraf and brands this desk");
  const adm = await maintainerPage(browser);
  await adm.goto(`${BASE}/admin`);
  await adm.getByRole("button", { name: "Use a browser / hardware wallet" }).click();
  const table = adm.getByTestId("all-sarrafs");
  await table.waitFor({ timeout: 90_000 });
  const deskRow = table.locator("tbody tr", { hasText: deskAddr.toLowerCase().slice(-4) }).first();
  await deskRow.getByRole("button", { name: "Edit" }).click();
  const brand = `Golestan Exchange ${handle}`;
  await adm.getByLabel("Display name").fill(brand);
  await adm.getByLabel("Upload image").check();
  await adm.locator('input[type=file][accept*="image/png"]').setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: PNG });
  await adm.getByRole("button", { name: "Sign and save" }).click();
  await adm.getByText("Saved.").waitFor({ timeout: 60_000 });
  const prof = (await (await fetch(`${BASE}/_indexer/sarraf/${deskAddr}/profile`)).json()).profile;
  if (prof?.name !== brand || !prof?.logo) throw new Error(`profile not saved: ${JSON.stringify(prof)}`);
  await table.getByText(brand).waitFor({ timeout: 60_000 });
  console.log(`  ✓ /admin lists ${await table.locator("tbody tr").count()} sarrafs; desk branded "${brand}" with a logo (indexer agrees)`);
  await shot(adm, "admin-desk-branded");

  step("7h. courier flag off: no courier / offline-notes route or UI is reachable on this build");
  const COURIER_UI = /courier|sign & relay|offline cash|pay offline|offline note|carve/i;
  async function noCourier(page, where) {
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    const txt = await page.locator("body").innerText();
    const hit = txt.match(COURIER_UI);
    if (hit) throw new Error(`courier/offline UI visible on ${where}: "${hit[0]}"`);
    const links = await page.locator('a[href^="/notes"], a[href^="/market"], a[href*="courier"]').count();
    if (links) throw new Error(`${links} link(s) to notes/market/courier on ${where}`);
  }
  for (const [path, lands] of [["/notes", "/"], ["/notes/carve", "/"], ["/notes/redeem", "/"], ["/market", "/"], ["/market/offer/1", "/"],
    [`/send?to=${deskPay}&method=courier`, "/pay"]]) {
    await cust.goto(`${BASE}${path}`);
    await cust.waitForURL((u) => u.pathname === lands, { timeout: 30_000 });
    await noCourier(cust, path);
  }
  for (const path of ["/", `/pay?to=${deskPay}&amount=1`, "/receive", "/security", "/recovery", "/cash-out", "/help"]) {
    await cust.goto(`${BASE}${path}`);
    await noCourier(cust, path);
  }
  await desk.goto(`${BASE}/desk/disputes`);
  await desk.waitForURL((u) => u.pathname === "/desk", { timeout: 30_000 });
  for (const path of ["/desk", "/desk/counter", "/desk/help"]) {
    await desk.goto(`${BASE}${path}`);
    await noCourier(desk, path);
  }
  console.log("  ✓ /notes*, /market*, /send?method=courier and /desk/disputes redirect; no courier/offline UI or link on 9 pages");

  step("7i. push: the toggle degrades quietly in headless Chromium; with a stubbed PushManager it subscribes WITH the session");
  await cust.goto(`${BASE}/security`);
  const pushBox = cust.getByTestId("push-toggle");
  await pushBox.getByText(/never contain amounts/).waitFor({ timeout: 30_000 }); // state resolved (not "loading")
  const realSwitch = pushBox.getByRole("switch");
  if (await realSwitch.count()) {
    await realSwitch.click();
    await pushBox.getByText("Turning on…").waitFor({ state: "detached", timeout: 60_000 });
  }
  const QUIET = /can't show notifications|blocked for Dovizir|not available right now|Couldn't turn notifications on/;
  const quiet = (await pushBox.innerText()).match(QUIET);
  if (!quiet) throw new Error(`push toggle did not degrade to a quiet line: ${await pushBox.innerText()}`);
  console.log(`  ✓ real headless push degrades to: "${quiet[0]}…"`);
  await shot(cust, "push-degraded");
  // Now with permission granted and a stubbed PushManager (headless has no
  // push service): the app must POST /push/subscribe carrying the read session.
  const stub = {
    endpoint: `https://fcm.googleapis.com/fcm/send/e2e-stub-${Date.now()}`,
    p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
  await cust.context().grantPermissions(["notifications"], { origin });
  await cust.context().addInitScript((st) => {
    if (!("PushManager" in window) || !("Notification" in window)) return;
    // Headless Chromium reports "denied" even after grantPermissions.
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => "granted" });
    Notification.requestPermission = async () => "granted";
    let sub = null;
    const make = (key) => ({
      endpoint: st.endpoint, expirationTime: null, options: { userVisibleOnly: true, applicationServerKey: key },
      toJSON: () => ({ endpoint: st.endpoint, expirationTime: null, keys: { p256dh: st.p256dh, auth: st.auth } }),
      unsubscribe: async () => { sub = null; return true; },
    });
    PushManager.prototype.subscribe = async function (o) {
      const k = o.applicationServerKey;
      sub = make(k instanceof ArrayBuffer ? k : k.buffer.slice(k.byteOffset, k.byteOffset + k.byteLength));
      return sub;
    };
    PushManager.prototype.getSubscription = async function () { return sub; };
    PushManager.prototype.permissionState = async function () { return "granted"; };
  }, stub);
  await cust.goto(`${BASE}/security`);
  const sw = cust.getByTestId("push-toggle").getByRole("switch");
  await sw.waitFor({ timeout: 30_000 });
  const subReq = cust.waitForRequest((q) => q.url().endsWith("/push/subscribe") && q.method() === "POST", { timeout: 90_000 });
  await sw.click();
  const pq = await subReq;
  const ps = await pq.response();
  const pbody = pq.postDataJSON();
  if (!/^Bearer \S+/.test(pq.headers().authorization ?? "")) throw new Error("POST /push/subscribe went out without the read session");
  if (pbody.endpoint !== stub.endpoint || pbody.keys?.p256dh !== stub.p256dh || pbody.keys?.auth !== stub.auth) throw new Error(`subscribe body ${JSON.stringify(pbody)}`);
  if (ps.status() !== 201) throw new Error(`POST /push/subscribe → ${ps.status()} ${await ps.text()}`);
  await cust.getByText("Notifications are on for this device.").waitFor();
  await shot(cust, "push-on-stubbed");
  console.log(`  ✓ POST /push/subscribe with the session (Bearer) → 201 ${JSON.stringify(await ps.json())}`);
  // ...and off again (DELETE, same session), so nothing is ever pushed to the stub endpoint.
  const delReq = cust.waitForRequest((q) => q.url().endsWith("/push/subscribe") && q.method() === "DELETE", { timeout: 60_000 });
  await sw.click();
  const dq = await delReq;
  const ds = await dq.response();
  if (ds.status() !== 200 || !/^Bearer \S+/.test(dq.headers().authorization ?? "")) throw new Error(`DELETE /push/subscribe → ${ds.status()}`);
  await cust.locator("[data-testid=push-toggle] [role=switch][aria-checked=false]").waitFor();
  console.log("  ✓ turned off again: DELETE /push/subscribe with the session → 200");

  step("7j. add a device: only from /recovery, warning + the new device's code (Persian digits); then remove it");
  const OWN7 = [{ type: "function", name: "ownerAtIndex", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "bytes" }] },
    { type: "function", name: "nextOwnerIndex", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    { type: "function", name: "isOwnerPublicKey", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "bytes32" }], outputs: [{ type: "bool" }] }];
  const tablet = await persona(browser, "tablet");
  await tablet.goto(`${BASE}/recovery`);
  await tablet.getByRole("button", { name: "Create a key on this phone" }).click();
  const tabletKey = (await tablet.getByText(/^dvzkey:[0-9a-f]{64}:[0-9a-f]{64}$/).first().textContent()).trim();
  const [tx, ty] = tabletKey.split(":").slice(1).map((h) => `0x${h}`);
  const code = (await tablet.getByTestId("device-code").textContent()).trim();
  const isOwner = () => pub.readContract({ address: custAddr, abi: OWN7, functionName: "isOwnerPublicKey", args: [tx, ty] });
  // A link carrying a key does nothing: the flow has to be started by hand.
  await openRecovery(cust, `?key=${encodeURIComponent(tabletKey)}#${encodeURIComponent(tabletKey)}`);
  await cust.getByTestId("devices").waitFor();
  await cust.waitForTimeout(1500);
  if (await cust.locator("textarea").count() || await cust.getByTestId("add-device-warning").count()) throw new Error("a link started the add-device flow");
  const warning = cust.getByTestId("add-device-warning");
  const openWarning = async (loc) => {
    const m = messages(loc);
    await openRecovery(cust);
    await cust.getByRole("button", { name: m.v1h.addStart }).click();
    await cust.locator("textarea").fill(tabletKey);
    await cust.getByRole("button", { name: m.v1h.addContinue }).click();
    await warning.waitFor();
  };
  await shots360(cust, "add-device-warning", openWarning);
  await openWarning(LOCALE);
  const give = warning.getByRole("button", { name: "It is my device: give it full control" });
  if (await give.isEnabled()) throw new Error("add device enabled without the code");
  await warning.locator("#add-code").fill(code === "0000" ? "1111" : "0000");
  if (await give.isEnabled()) throw new Error("add device enabled with a wrong code");
  await warning.locator("#add-code").fill(code.replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]));
  await give.click();
  await cust.getByText(/^Device added\./).waitFor({ timeout: 120_000 });
  if (!(await isOwner())) throw new Error("the new device is not an owner on chain");
  console.log("  ✓ added (sponsored) after the warning and the code in Persian digits");
  const ownerRows = cust.getByTestId("devices").getByTestId("owner");
  await cust.locator('[data-testid=owner][data-removable=ok]').waitFor({ timeout: 60_000 });
  const kinds = await ownerRows.evaluateAll((els) => els.map((e) => e.dataset.removable).sort());
  if (kinds.join() !== "ok,recovery,thisDevice") throw new Error(`owner rows: ${kinds}`);
  await shots360(cust, "devices-list", async () => {
    await openRecovery(cust);
    await cust.locator('[data-testid=owner][data-removable=ok]').waitFor({ timeout: 60_000 });
    await cust.getByTestId("devices").scrollIntoViewIfNeeded();
  });
  await cust.locator('[data-testid=owner][data-removable=ok]').getByRole("button", { name: "Remove" }).click();
  await shot(cust, "remove-device-confirm");
  await cust.getByTestId("remove-device-confirm").getByRole("button", { name: "Remove" }).click();
  await cust.getByText("Device removed.").waitFor({ timeout: 120_000 });
  if (await isOwner()) throw new Error("the removed device is still an owner");
  console.log("  ✓ removed (sponsored); this device and the recovery module have no Remove button");

  step("8. lost phone: the new phone makes a key; the desk starts a recovery and withdraws it");
  const RQ = [{ type: "function", name: "requestOf", stateMutability: "view", inputs: [{ type: "address" }],
    outputs: [{ type: "tuple", components: [{ name: "x", type: "bytes32" }, { name: "y", type: "bytes32" }, { name: "readyAt", type: "uint64" }, { name: "initiatedBy", type: "address" }, { name: "cursor", type: "uint64" }, { name: "started", type: "bool" }] }] },
    { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }];
  const reqOf = (a) => pub.readContract({ address: dep.recoveryModule, abi: RQ, functionName: "requestOf", args: [a] });
  const recovererOf = (a) => r(dep.recoveryModule, ["recovererOf", ["address"], "address"], [a]);
  const until = async (what, fn, tries = 60) => {
    for (let i = 0; ; i++) {
      const v = await fn();
      if (v) return v;
      if (i >= tries) throw new Error(`${what}: timed out`);
      await new Promise((res) => setTimeout(res, 2000));
    }
  };
  const phone2 = await persona(browser, "new-phone");
  await phone2.goto(`${BASE}/recovery`);
  await phone2.getByRole("button", { name: "Create a key on this phone" }).click();
  const keyText = (await phone2.getByText(/^dvzkey:[0-9a-f]{64}:[0-9a-f]{64}$/).first().textContent()).trim();
  const [newX, newY] = keyText.split(":").slice(1).map((h) => `0x${h}`);
  await shots360(phone2, "new-phone-key", async () => {
    await phone2.goto(`${BASE}/recovery`);
    await phone2.getByTestId("device-code").scrollIntoViewIfNeeded();
  });
  async function deskStartRecovery(label) {
    await desk.goto(`${BASE}/desk/recovery`);
    await desk.getByPlaceholder("0x…").first().fill(`@${handle}`); // the owner knows their handle, not their address
    await desk.getByTestId("recovery-resolved").waitFor();
    await desk.getByPlaceholder("dvzkey:…").fill(keyText);
    await desk.getByRole("button", { name: /Start recovery/ }).click();
    await desk.getByRole("button", { name: "Withdraw request" }).waitFor({ timeout: 120_000 });
    const q = await until(`${label}: request on-chain`, async () => { const x = await reqOf(custAddr); return x.readyAt !== 0n && x; });
    console.log(`  ${label}: started, readyAt ${new Date(Number(q.readyAt) * 1000).toISOString()}`);
    return q;
  }
  await deskStartRecovery("request 1");
  await shots360(desk, "desk-recovery-account-code", async () => {
    await desk.goto(`${BASE}/desk/recovery`);
    await desk.locator("main input[dir=ltr]").first().fill(`@${handle}`);
    await desk.locator("[data-testid=recovery-account-code] summary").click();
  });
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(`@${handle}`);
  await desk.getByRole("button", { name: "Withdraw request" }).waitFor();
  await shot(desk, "desk-recovery-started");
  await cust.goto(`${BASE}/`);
  await cust.getByText(/Someone started a recovery/).waitFor();
  await shot(cust, "old-phone-recovery-banner");
  await desk.getByRole("button", { name: "Withdraw request" }).click();
  await until("request 1 withdrawn", async () => (await reqOf(custAddr)).readyAt === 0n);
  console.log("  ✓ request 1 seen by the old phone and withdrawn by the desk");

  step("8a. member veto: the old phone cancels the desk's request FROM THE APP, sponsored (member holds 0 CELO); twice, a fresh veto budget per request");
  const SPONSORED = parseAbiItem("event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost)");
  const VETO = [{ type: "function", name: "vetoUsageOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ name: "readyAt", type: "uint64" }, { name: "count", type: "uint64" }] },
    { type: "function", name: "CANCELS_PER_REQUEST", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }];
  const perRequest = await pub.readContract({ address: dep.paymaster, abi: VETO, functionName: "CANCELS_PER_REQUEST" });
  for (const n of [1, 2]) {
    const req = await deskStartRecovery(`request ${n + 1}`);
    if ((await pub.getBalance({ address: custAddr })) !== 0n) throw new Error("the member holds CELO: a veto could self-pay");
    const from = await pub.getBlockNumber();
    await openRecovery(cust);
    const banner = cust.locator("#cancel-recovery");
    await banner.getByText(/Someone started a recovery/).waitFor({ timeout: 60_000 });
    if (n === 1) await shot(cust, "member-veto-banner");
    await banner.getByRole("button", { name: "Cancel — this wasn't me" }).click();
    await until(`veto ${n}: request cancelled on-chain`, async () => (await reqOf(custAddr)).readyAt === 0n);
    await banner.waitFor({ state: "detached", timeout: 60_000 });
    if (await cust.getByText("That did not work. Please try again.").count()) throw new Error(`veto ${n}: the app shows an error`);
    const logs = await pub.getLogs({ address: dep.paymaster, event: SPONSORED, args: { sender: custAddr }, fromBlock: from });
    const veto = logs.find((l) => l.args.sarraf === zeroAddress);
    if (!veto) throw new Error(`veto ${n}: no Sponsored(sender=member, sarraf=0) — not sponsored through the veto path (${logs.length} other sponsored ops)`);
    const [vReady, vCount] = await pub.readContract({ address: dep.paymaster, abi: VETO, functionName: "vetoUsageOf", args: [custAddr] });
    if (vReady !== req.readyAt || vCount !== 1n) throw new Error(`veto ${n}: budget ${vCount} for readyAt ${vReady}, want 1 for ${req.readyAt}`);
    const celo = await pub.getBalance({ address: custAddr });
    if (celo !== 0n) throw new Error(`veto ${n}: the member now holds ${celo} wei`);
    await shot(cust, `member-veto-${n}-cancelled`);
    console.log(`  ✓ veto ${n}: cancelled on-chain by the member's own op, SPONSORED on the veto path (${Number(veto.args.actualGasCost) / 1e18} ${chain.nativeCurrency.symbol}), member still 0 ${chain.nativeCurrency.symbol}; veto budget for THIS request ${vCount}/${perRequest}`);
  }
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(custAddr);
  await desk.getByRole("button", { name: /Start recovery/ }).waitFor();
  await desk.waitForTimeout(1500);
  if (await desk.getByRole("button", { name: "Complete recovery" }).count()) throw new Error("the desk still shows a pending request after the veto");
  await shot(desk, "desk-recovery-after-veto");

  step("8b. ops dashboard: the maintainer sees the pending recovery with time left, the paymaster burn and the indexer lag");
  const req4 = await deskStartRecovery("request 4");
  const req4Block = await pub.getBlockNumber();
  await until("indexer synced past request 4", async () =>
    BigInt((await (await fetch(`${BASE}/_indexer/health`)).json()).lastSyncedBlock ?? 0) >= req4Block);
  const opsResp = adm.waitForResponse((x) => new URL(x.url()).pathname.endsWith("/admin/ops") && x.status() === 200, { timeout: 120_000 });
  await adm.goto(`${BASE}/admin?tab=ops`);
  const useWallet = adm.getByRole("button", { name: "Use a browser / hardware wallet" });
  const signIn = adm.getByTestId("ops-signin").getByRole("button", { name: "Sign in" });
  await useWallet.or(signIn).or(adm.getByTestId("ops-dashboard")).first().waitFor({ timeout: 60_000 });
  if (await useWallet.isVisible()) await useWallet.click();
  await signIn.or(adm.getByTestId("ops-dashboard")).first().waitFor({ timeout: 60_000 });
  if (await signIn.isVisible()) await signIn.click();
  const opsRes = await opsResp;
  const ops = await opsRes.json();
  const [head, epDeposit] = await Promise.all([
    pub.getBlock({ blockTag: "latest" }),
    pub.readContract({ address: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789", abi: [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] }], functionName: "balanceOf", args: [dep.paymaster] }),
  ]);
  await adm.getByTestId("ops-dashboard").waitFor();
  const rrow = ops.recoveries.find((x) => x.account === custAddr.toLowerCase());
  if (!rrow) throw new Error(`/admin/ops lists no recovery for the member (${ops.recoveries.length} rows)`);
  const chainLeft = Number(req4.readyAt) - Number(head.timestamp);
  const bad = [];
  if (rrow.status !== "pending") bad.push(`status ${rrow.status}`);
  if (rrow.executesAt !== Number(req4.readyAt)) bad.push(`executesAt ${rrow.executesAt} ≠ readyAt ${req4.readyAt}`);
  if (rrow.sarraf !== deskAddr.toLowerCase()) bad.push(`sarraf ${rrow.sarraf}`);
  if (rrow.handle !== handle) bad.push(`handle ${rrow.handle}`);
  if (Math.abs(rrow.secondsLeft - chainLeft) > 120) bad.push(`secondsLeft ${rrow.secondsLeft} but the chain says ${chainLeft} (readyAt − head block time)`);
  // Paymaster: the deposit is the EntryPoint's balance; the 24h/7d windows are
  // recomputed from the chain's UserOperationEvents (indexed blocks only).
  // The card shows the MAINTAINER's own balance, not the sarrafs' tanks.
  const ownFund = await pub.readContract({ address: dep.paymaster, abi: [{ type: "function", name: "maintainerFund", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }], functionName: "maintainerFund" });
  if (BigInt(ops.paymaster.deposit) !== ownFund) bad.push(`deposit ${ops.paymaster.deposit} ≠ maintainerFund ${ownFund}`);
  if (ownFund > epDeposit) bad.push("maintainer fund above the EntryPoint deposit");
  const UOE = parseAbiItem("event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)");
  const startBlock = BigInt(execFileSync("bash", ["-c", 'cat "$1" 2>/dev/null || echo 0', "_", DEP_FILE.replace(/\.json$/, ".startblock")], { encoding: "utf8" }).trim() || "0"); // as stack.sh: a local anvil has none
  const uoe = await pub.getLogs({ address: "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789", event: UOE, args: { paymaster: dep.paymaster }, fromBlock: startBlock, toBlock: BigInt(ops.indexer.lastSyncedBlock) });
  const times = new Map();
  for (const l of uoe) if (!times.has(l.blockNumber)) times.set(l.blockNumber, Number((await pub.getBlock({ blockNumber: l.blockNumber })).timestamp));
  const win = (secs) => uoe.filter((l) => times.get(l.blockNumber) > ops.generatedAt - secs);
  const sum = (ls) => ls.reduce((a, l) => a + l.args.actualGasCost, 0n);
  const d1 = win(86400), d7 = win(7 * 86400);
  // Burn: only what the maintainer paid (Sponsored with a zero sarraf).
  const paidOwn = new Set((await pub.getLogs({ address: dep.paymaster, event: parseAbiItem("event Sponsored(address indexed sender, address indexed sarraf, uint256 actualGasCost)"), args: { sarraf: zeroAddress }, fromBlock: startBlock, toBlock: BigInt(ops.indexer.lastSyncedBlock) })).map((l) => l.transactionHash));
  const ownOps = (ls) => ls.filter((l) => paidOwn.has(l.transactionHash));
  const burn = sum(ownOps(d1)) > sum(ownOps(d7)) / 7n ? sum(ownOps(d1)) : sum(ownOps(d7)) / 7n;
  if (ops.paymaster.d7.ops !== d7.length || BigInt(ops.paymaster.d7.gas) !== sum(d7)) bad.push(`d7 ${ops.paymaster.d7.ops} ops/${ops.paymaster.d7.gas} ≠ chain ${d7.length}/${sum(d7)}`);
  if (ops.paymaster.d1.ops !== d1.length || BigInt(ops.paymaster.d1.gas) !== sum(d1)) bad.push(`d1 ${ops.paymaster.d1.ops} ops/${ops.paymaster.d1.gas} ≠ chain ${d1.length}/${sum(d1)}`);
  if (BigInt(ops.paymaster.burnPerDay) !== burn) bad.push(`burnPerDay ${ops.paymaster.burnPerDay} ≠ chain ${burn}`);
  if (burn === 0n) bad.push("burn 0 although the maintainer paid two vetoes");
  const vetoRow = ops.paymaster.perSarraf.find((x) => x.sarraf === zeroAddress);
  if (!vetoRow || vetoRow.d7.ops < 2) bad.push(`veto path row ${JSON.stringify(vetoRow)} (want ≥ 2 ops: the two vetoes)`);
  // Indexer lag against the chain head.
  const idx = ops.indexer;
  if (idx.head === null || Math.abs(Number(idx.head) - Number(head.number)) > 5) bad.push(`indexer head ${idx.head} vs chain ${head.number}`);
  if (idx.lag !== Number(idx.head) - Number(idx.lastSyncedBlock) || idx.lag > 30) bad.push(`lag ${idx.lag} (head ${idx.head}, synced ${idx.lastSyncedBlock})`);
  if (Math.abs(ops.generatedAt - Number(head.timestamp)) > 120) bad.push(`generatedAt ${ops.generatedAt} is not chain time ${head.timestamp}`);
  if (bad.length) throw new Error(`/admin/ops disagrees with the chain: ${bad.join("; ")}`);
  // ...and the UI shows it.
  const urow = adm.getByTestId("ops-recoveries-table").locator("tbody tr", { hasText: `@${handle}` });
  await urow.waitFor();
  const utext = await urow.innerText();
  const m = utext.match(/(\d+)d (\d+)h/);
  if (!/Veto window open/.test(utext) || !m || Math.abs(Number(m[1]) * 86400 + Number(m[2]) * 3600 - chainLeft) > 3600 + 120)
    throw new Error(`ops recovery row shows "${utext.replace(/\s+/g, " ")}", chain says ${chainLeft}s left`);
  const pmText = await adm.getByTestId("ops-paymaster").innerText();
  const depShown = (Number(ownFund) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (!pmText.includes(`${depShown} ${chain.nativeCurrency.symbol}`) || !/Burn rate/.test(pmText)) throw new Error(`paymaster card: ${pmText.replace(/\s+/g, " ")}`);
  const ixText = await adm.getByTestId("ops-indexer").innerText();
  if (!/\d+ blocks/.test(ixText) || !ixText.includes(String(idx.head).slice(0, -2))) throw new Error(`indexer card: ${ixText.replace(/\s+/g, " ")}`);
  await urow.scrollIntoViewIfNeeded();
  await shot(adm, "ops-recovery-row");
  console.log(`  ✓ ops: @${handle} pending, ${m[0]} left (chain: ${(chainLeft / 3600).toFixed(1)} h), executes at readyAt`);
  console.log(`  ✓ ops: deposit ${depShown} ${chain.nativeCurrency.symbol} = maintainerFund; burn ${Number(burn) / 1e18}/day; 7d ${d7.length} ops = chain; veto path ${vetoRow.d7.ops} ops`);
  console.log(`  ✓ ops: indexer lag ${idx.lag} blocks (synced ${idx.lastSyncedBlock}, head ${idx.head}; chain ${head.number})`);

  step("8c. opt-out re-arm guard (#79): the member turns recovery off, then on again, while the request is pending; it must never execute");
  if (!PUBLIC_CHAIN) {
    console.log("  " + sh("warp.sh", "73h")); // let it mature first: the dangerous case is a request already past its delay
    await pub.simulateContract({ address: dep.recoveryModule, abi: RQ, functionName: "execute", args: [custAddr], account: deskAddr }); // executable now
    console.log("  request 4 is past its 72 h: executable");
  }
  await openRecovery(cust);
  const choice = cust.getByTestId("recovery-choice");
  await cust.locator("[data-testid=recovery-choice][data-on=true]").waitFor({ timeout: 60_000 });
  // OFF asks first; Cancel is the focused default and changes nothing.
  const confirmOff = cust.getByTestId("recovery-off-confirm");
  await choice.getByRole("button", { name: "Turn off recovery" }).click();
  await confirmOff.waitFor();
  if (!(await confirmOff.getByRole("button", { name: "Cancel" }).evaluate((b) => b === document.activeElement)))
    throw new Error("the turn-off confirmation does not default to Cancel");
  await shot(cust, "member-recovery-off-confirm");
  await confirmOff.getByRole("button", { name: "Cancel" }).click();
  await confirmOff.waitFor({ state: "hidden" });
  if ((await recovererOf(custAddr)) === zeroAddress) throw new Error("Cancel turned recovery off");
  await choice.getByRole("button", { name: "Turn off recovery" }).click();
  await confirmOff.getByRole("button", { name: "Turn off", exact: true }).click();
  await cust.locator("[data-testid=recovery-choice][data-on=false]").waitFor({ timeout: 120_000 });
  if ((await recovererOf(custAddr)) !== zeroAddress) throw new Error("opt-out did not reach the chain");
  if ((await reqOf(custAddr)).readyAt !== 0n) throw new Error("opt-out left the request pending");
  await cust.locator("#cancel-recovery").waitFor({ state: "detached", timeout: 60_000 });
  await shot(cust, "member-recovery-off");
  console.log("  ✓ off: recovererOf = 0 and the pending request is cancelled");
  // The opt-out sticks: after a reload, a sponsored write must not batch an automatic re-opt-in.
  await cust.goto(`${BASE}/pay?to=${deskPay}&amount=1`);
  await payNow(cust);
  await cust.getByText("Paid").first().waitFor({ timeout: 120_000 });
  if ((await recovererOf(custAddr)) !== zeroAddress) throw new Error("a later write silently re-opted the member into recovery");
  console.log("  ✓ a later sponsored payment (1 USDT) leaves recovery off");
  // ...and the home never nags about it: the member turned it off.
  await homeWithoutRecoveryPrompt(cust);
  console.log("  ✓ no recovery prompt after the member's own opt-out");
  await openRecovery(cust);
  await cust.locator("[data-testid=recovery-choice][data-on=false]").waitFor({ timeout: 60_000 });
  await turnOnRecovery(cust);
  await cust.locator("[data-testid=recovery-choice][data-on=true]").waitFor({ timeout: 120_000 });
  if ((await recovererOf(custAddr)).toLowerCase() !== deskAddr.toLowerCase()) throw new Error("opt-in did not reach the chain");
  const after = await reqOf(custAddr);
  if (after.readyAt !== 0n) throw new Error(`re-opting in RE-ARMED the old request (readyAt ${after.readyAt})`);
  const revert = await pub.simulateContract({ address: dep.recoveryModule, abi: RQ, functionName: "execute", args: [custAddr], account: deskAddr }).then(() => null, (e) => e.shortMessage ?? e.message);
  if (!revert || !/no request/.test(revert)) throw new Error(`execute(old request) after re-opt-in: ${revert ?? "SUCCEEDS"}`);
  await desk.goto(`${BASE}/desk/recovery`);
  await desk.getByPlaceholder("0x…").first().fill(custAddr);
  await desk.getByRole("button", { name: /Start recovery/ }).waitFor();
  await desk.waitForTimeout(1500);
  if (await desk.getByRole("button", { name: "Complete recovery" }).count()) throw new Error("the desk can still complete the old request");
  await shot(cust, "member-recovery-on-again");
  console.log(`  ✓ on again: recovererOf = desk, the old request is gone and execute() reverts ("${revert.match(/Recovery: [a-z ]+/)?.[0] ?? revert}")`);

  if (PUBLIC_CHAIN) {
    // A public chain's 72-hour delay can't be skipped: stop here.
    finish(true, `recovery execution: anvil and the Celo fork only (${QA_TARGET})`);
    throw DONE;
  }

  step("8d. recovery executes after 72 h on the fork: the new phone takes over and the old key is removed");
  const OWN = [{ type: "function", name: "nextOwnerIndex", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
    { type: "function", name: "ownerAtIndex", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "bytes" }] },
    { type: "function", name: "isOwnerPublicKey", stateMutability: "view", inputs: [{ type: "bytes32" }, { type: "bytes32" }], outputs: [{ type: "bool" }] },
    { type: "function", name: "isOwnerAddress", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }];
  const own = (fn, args = []) => pub.readContract({ address: custAddr, abi: OWN, functionName: fn, args });
  async function owners() {
    const n = Number(await own("nextOwnerIndex"));
    const out = [];
    for (let i = 0; i < n; i++) { const b = await own("ownerAtIndex", [BigInt(i)]); if (b !== "0x") out.push(b); }
    return out;
  }
  const ownersBefore = await owners();
  const oldKeys = ownersBefore.filter((b) => b.length === 2 + 128).map((b) => [`0x${b.slice(2, 66)}`, `0x${b.slice(66)}`]);
  if (!oldKeys.length) throw new Error(`no passkey owner on the account before recovery: ${ownersBefore.join(",")}`);
  await deskStartRecovery("request 5");
  console.log("  " + sh("warp.sh", "73h"));
  await desk.reload();
  await desk.getByPlaceholder("0x…").first().fill(custAddr);
  await desk.getByRole("button", { name: "Complete recovery" }).click();
  await until("recovery completed", async () => (await reqOf(custAddr)).readyAt === 0n);
  const afterOwners = await owners();
  for (const [x, y] of oldKeys) if (await own("isOwnerPublicKey", [x, y])) throw new Error(`old passkey ${x.slice(0, 10)}… is still an owner`);
  if (!(await own("isOwnerPublicKey", [newX, newY]))) throw new Error("the new phone's key is not an owner");
  if (!(await own("isOwnerAddress", [dep.recoveryModule]))) throw new Error("the RecoveryModule was removed");
  if (afterOwners.length !== 2) throw new Error(`owners after recovery: ${afterOwners.length} (want 2: the new key + the module)`);
  console.log(`  ✓ recovery executed on-chain: owners ${ownersBefore.length} → ${afterOwners.length} (new phone key + RecoveryModule); the ${oldKeys.length} old passkey(s) removed`);
  await phone2.goto(`${BASE}/recovery`);
  // The new phone is not signed in: it scans or pastes the account code its sarraf shows.
  await phone2.getByRole("button", { name: "Use my account on this phone" }).locator("xpath=preceding-sibling::input[1]").fill(custAddr);
  await phone2.getByRole("button", { name: "Use my account on this phone" }).click();
  // A new phone has not been told its @handle: one tap signs in and asks.
  await phone2.getByRole("button", { name: "I already have a handle" }).click();
  await phone2.getByText(`@${handle}`).first().waitFor({ timeout: 60_000 });
  await shot(phone2, "new-phone-same-account");
  await phone2.goto(`${BASE}/pay?to=${deskPay}&amount=5`);
  await payNow(phone2);
  await phone2.getByText("Paid").first().waitFor({ timeout: 120_000 });
  const bal2 = await r(dep.iouToken, ["totalBalanceOf", ["address"], "uint256"], [custAddr]);
  console.log(`  new phone paid 5 from the recovered account → balance ${Number(bal2) / 1e6} USDT (expect 144: 150 − 1 − 5)`);
  step("9. leave and rejoin: leaving cleared recovery, so the member is asked (once, dismissible) to switch it on again");
  const sarrafOf = () => r(dep.memberRegistry, ["sarrafOf", ["address"], "address"], [custAddr]);
  await phone2.goto(`${BASE}/recovery`);
  await phone2.locator("[data-testid=recovery-choice][data-on=true]").waitFor({ timeout: 60_000 }).catch(async () => {
    await turnOnRecovery(phone2);
    await phone2.locator("[data-testid=recovery-choice][data-on=true]").waitFor({ timeout: 120_000 });
  });
  await phone2.goto(`${BASE}/security`);
  await phone2.getByRole("button", { name: "Leave this sarraf" }).click();
  await phone2.locator("#leave-confirm").fill("LEAVE");
  await phone2.locator("#leave [role=alertdialog]").getByRole("button", { name: /^Leave / }).click();
  await until("left the sarraf", async () => (await sarrafOf()) === zeroAddress);
  if ((await recovererOf(custAddr)) !== zeroAddress) throw new Error("leaving did not clear the recoverer");
  console.log("  " + sh("warp.sh", "73h")); // leave(0): nobody may add the account for 72 h
  await desk.goto(`${BASE}/desk/members`);
  await desk.getByRole("textbox", { name: "@handle / 0x…", exact: true }).fill(custAddr); // the scan card's input
  await desk.getByTestId("manual-level").selectOption("1");
  await desk.getByRole("button", { name: "Approve", exact: true }).click();
  await until("rejoined", async () => (await sarrafOf()).toLowerCase() === deskAddr.toLowerCase());
  const prompt = phone2.getByTestId("recovery-prompt");
  await phone2.setViewportSize({ width: 360, height: 780 });
  for (const loc of ["fa", "en"].filter((l) => l !== LOCALE).concat(LOCALE)) {
    await phone2.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
    await phone2.goto(`${BASE}/`);
    await prompt.waitFor();
    const wide = await phone2.evaluate(() => document.documentElement.scrollWidth);
    if (wide > 360) throw new Error(`recovery prompt (${loc}): horizontal scroll, ${wide}px`);
    await phone2.waitForTimeout(1000); // fonts and the sarraf profile
    await shot(phone2, `recovery-prompt-360-${loc}`);
  }
  await prompt.getByRole("button", { name: "Not now" }).click();
  await prompt.waitFor({ state: "detached" });
  await homeWithoutRecoveryPrompt(phone2);
  console.log("  ✓ prompt shown after leave + rejoin; \"Not now\" holds across a reload");
  await phone2.evaluate((a) => localStorage.removeItem(`dovizir.recovery.prompt.dismissed.${a.toLowerCase()}`), custAddr);
  await phone2.goto(`${BASE}/`);
  await prompt.getByRole("link", { name: "Set up recovery" }).click();
  await phone2.locator("[data-testid=recovery-choice][data-on=false]").waitFor({ timeout: 60_000 });
  await shot(phone2, "recovery-prompt-target-360");
  if ((await recovererOf(custAddr)) !== zeroAddress) throw new Error("the prompt switched recovery on by itself");
  await turnOnRecovery(phone2);
  await phone2.locator("[data-testid=recovery-choice][data-on=true]").waitFor({ timeout: 120_000 });
  await phone2.goto(`${BASE}/`);
  await phone2.getByText(`@${handle}`).first().waitFor({ timeout: 60_000 });
  if (await prompt.count()) throw new Error("the prompt is still shown with recovery on");
  await phone2.goto(`${BASE}/recovery`);
  await phone2.getByTestId("recovery-choice").getByRole("button", { name: "Turn off recovery" }).click();
  await phone2.getByTestId("recovery-off-confirm").getByRole("button", { name: "Turn off", exact: true }).click();
  await phone2.locator("[data-testid=recovery-choice][data-on=false]").waitFor({ timeout: 120_000 });
  await homeWithoutRecoveryPrompt(phone2);
  console.log("  ✓ the link leads to the opt-in; after the member's own \"off\" the prompt does not come back");

  step("10. deposit charge: 0.1% from every sponsored desk deposit, into the CostTreasury; its gas share is bought as locked gas");
  {
    const dep10 = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
    const rpc = async (method, params) => {
      const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      if (j.error) throw new Error(j.error.message);
      return j.result;
    };
    const pool = (fn, args = [], inputs = []) => pub.readContract({ address: dep10.reservePool,
      abi: [{ type: "function", name: fn, stateMutability: "view", inputs: inputs.map((type) => ({ type })), outputs: [{ type: "uint256" }] }], functionName: fn, args });
    const costs = (fn, args = [], inputs = []) => r(dep10.costTreasury, [fn, inputs, "uint256"], args);
    const narrow = async (page, path, name, ready, prepare) => {
      await page.setViewportSize({ width: 360, height: 780 });
      for (const loc of ["fa", "en"]) {
        await page.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
        await page.goto(`${BASE}${path}`);
        if (prepare) await prepare(page);
        await page.getByTestId(ready).first().waitFor({ timeout: 90_000 });
        await page.waitForTimeout(1500);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        if (wide > 360) throw new Error(`${name} (${loc}): horizontal scroll, ${wide}px`);
        await shot(page, `${name}-360-${loc}`);
      }
    };
    const typeDeposit = (amount) => async (page) => {
      await page.getByTestId("desk-deposit-amount").fill(amount);
    };
    const deposit = async (amount, done) => {
      await desk.goto(`${BASE}/desk`);
      await typeDeposit(amount)(desk);
      await desk.getByRole("button", { name: "Deposit USDT" }).click();
      await until(`deposit ${amount}`, done);
    };
    await narrow(desk, "/desk", "fee-active", "deposit-cost", typeDeposit("100"));
    const supply = await pool("backingOf", [deskAddr], ["address"]);
    const charged = await costs("totalCharged");
    const locked = () => r(dep10.paymaster, ["lockedOf", ["address"], "uint256"], [deskAddr]);
    const lockedBefore = await locked();
    await deposit("100", async () => (await costs("totalCharged")) - charged === 100_000n);
    await until("supply", async () => (await pool("backingOf", [deskAddr], ["address"])) - supply === 99_900_000n);
    // The first deposits of the run set money aside for gas; the desk app moves
    // it on by itself after a deposit of 0.5 USDT or more of it.
    await until("gas share", async () => (await costs("gasCredit", [deskAddr], ["address"])) < 500_000n);
    if ((await locked()) <= 0n && lockedBefore === 0n) throw new Error("no locked gas was bought");
    console.log("  ✓ a sponsored 100 USDT deposit paid 0.1 USDT into the CostTreasury and minted 99.9 hawala; the gas share became locked gas");
    for (const loc of ["fa", "en"]) {
      await desk.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
      await desk.goto(`${BASE}/desk/help/fees`);
      await desk.waitForTimeout(2500);
      await shot(desk, `fee-help-360-${loc}`);
    }
    await narrow(desk, "/desk/ledger", "fee-ledger", "ledger-fees");
    await narrow(desk, "/desk/counter", "fee-card", "issuance-fee-card");
    await narrow(desk, "/desk", "tank-locked", "tank-locked");
    await adm.setViewportSize({ width: 360, height: 780 });
    await narrow(adm, "/admin", "fee-admin", "admin-issuance-fee", async (page) => {
      const connect = page.getByTestId("admin-browser-wallet");
      await connect.or(page.getByTestId("admin-issuance-fee")).first().waitFor({ timeout: 60_000 });
      if (await connect.count()) await connect.first().click();
    });
    await narrow(adm, "/admin?tab=ops", "fee-ops", "ops-issuance", async (page) => {
      const sign = page.getByTestId("ops-signin").getByRole("button");
      await sign.or(page.getByTestId("ops-issuance")).first().waitFor({ timeout: 60_000 });
      if (await sign.count()) await sign.first().click();
    });
    const before = await pool("backingOf", [deskAddr], ["address"]);
    await deposit("10", async () => (await pool("backingOf", [deskAddr], ["address"])) - before === 9_990_000n);
    console.log("  ✓ and a 10 USDT deposit paid 0.01");
    // Running costs: the maintainer files a documented claim, the desk (all the
    // backing here) votes it down from its sponsored account.
    {
      const at390 = async (page, path, ready, name, prepare) => {
        await page.setViewportSize({ width: 390, height: 844 });
        for (const loc of ["fa", "en"]) {
          await page.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
          await page.goto(`${BASE}${path}`);
          if (prepare) await prepare(page);
          await page.getByTestId(ready).first().waitFor({ timeout: 90_000 });
          await page.waitForTimeout(1500);
          const wide = await page.evaluate(() => document.documentElement.scrollWidth);
          if (wide > 390) throw new Error(`${name} (${loc}): horizontal scroll, ${wide}px`);
          await shot(page, `${name}-390-${loc}`);
        }
      };
      const openAdmin = async (page) => {
        const connect = page.getByTestId("admin-browser-wallet");
        await connect.or(page.getByTestId("admin-cost-claims")).first().waitFor({ timeout: 60_000 });
        if (await connect.count()) await connect.first().click();
      };
      await adm.goto(`${BASE}/admin`);
      await openAdmin(adm);
      await adm.getByTestId("claim-amount").fill("8000");
      await adm.getByTestId("claim-file").setInputFiles({ name: "invoice.pdf", mimeType: "application/pdf", buffer: Buffer.from("servers, one month") });
      await adm.getByTestId("claim-link").fill("https://dovizir.example/invoice.pdf");
      await adm.getByTestId("claim-note").fill("Servers, one month");
      await adm.getByTestId("claim-submit").click();
      await confirmAction(adm);
      await until("claim filed", async () => (await costs("claimCount")) === 1n);
      await at390(adm, "/admin", "cost-claim", "claims-admin", openAdmin);
      // Voting is off at deploy: the desk sees the claim and its document, and no vote.
      await desk.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, "en");
      await desk.setViewportSize({ width: 390, height: 844 });
      await at390(desk, "/desk/counter", "cost-claim", "claims-desk-public");
      if (await desk.getByTestId("claim-vote-no").count() || await desk.getByTestId("claim-count").count()) throw new Error("a vote is offered with voting off");
      // The maintainer switches it on, for good; the next claim can be voted down.
      await adm.goto(`${BASE}/admin`);
      await openAdmin(adm);
      await adm.getByTestId("claim-enable-voting").click();
      await confirmAction(adm);
      await until("voting on", async () => r(dep10.costTreasury, ["votingEnabled", [], "bool"], []));
      await adm.getByTestId("claim-amount").fill("900");
      await adm.getByTestId("claim-file").setInputFiles({ name: "invoice2.pdf", mimeType: "application/pdf", buffer: Buffer.from("servers, next month") });
      await adm.getByTestId("claim-link").fill("https://dovizir.example/invoice2.pdf");
      await adm.getByTestId("claim-note").fill("Servers, next month");
      await adm.getByTestId("claim-submit").click();
      await confirmAction(adm);
      await until("second claim filed", async () => (await costs("claimCount")) === 2n);
      await desk.goto(`${BASE}/desk`);
      await desk.getByTestId("claim-vote-notice").first().waitFor({ timeout: 90_000 });
      await at390(desk, "/desk/counter", "claim-vote-no", "claims-desk-open");
      await desk.getByTestId("claim-vote-no").click();
      const voted = () => r(dep10.costTreasury, ["hasVoted", ["uint256", "address"], "bool"], [1n, deskAddr]);
      await until("the desk's no vote", voted);
      if (!(await r(dep10.costTreasury, ["isRejected", ["uint256"], "bool"], [1n]))) throw new Error("the only backer's no did not reject");
      if (await r(dep10.costTreasury, ["isRejected", ["uint256"], "bool"], [0n])) throw new Error("a claim filed with voting off was rejected");
      await at390(desk, "/desk/counter", "cost-claim", "claims-desk-voted");
      console.log("  ✓ a claim filed with voting off is public and unvotable; after the switch the desk votes the next one down");
    }
    // The desk just deposited: its own redeem waits 24h.
    await desk.goto(`${BASE}/desk/counter`);
    await desk.getByTestId("desk-redeem-amount").fill("1");
    await desk.getByTestId("desk-redeem-locked").waitFor({ timeout: 60_000 });
    if (!(await desk.getByRole("button", { name: /Redeem 1 / }).isDisabled())) throw new Error("redeem enabled inside the 24h wait");
    await desk.getByTestId("desk-redeem").scrollIntoViewIfNeeded();
    if (await desk.getByTestId("desk-redeem").getByText("0x0000").count()) throw new Error("a deposit is listed as a payment to the desk");
    await shot(desk, "desk-redeem-locked");
    await desk.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, LOCALE);
  }

  step("10b. moving is always free; a suspension takes notice and stops the desk, never the member");
  {
    const d = JSON.parse(execFileSync("cat", [DEP_FILE], { encoding: "utf8" }));
    const sarrafOf = async () => (await r(d.memberRegistry, ["sarrafOf", ["address"], "address"], [custAddr])).toLowerCase();
    const held = () => r(d.iouToken, ["totalBalanceOf", ["address"], "uint256"], [custAddr]);
    const other = await persona(browser, "desk2");
    const otherAddr = await createWallet(other, "/welcome", "Continue without an invite");
    console.log("  " + sh("fund.sh", otherAddr, "0", "20000"));
    await other.goto(`${BASE}/desk`);
    await other.getByTestId("tank-add").click();
    await other.getByTestId("tank-status").waitFor({ timeout: 120_000 });
    await other.reload();
    await writeWords(other);
    await expectChecklist(other, { words: "done", backing: "todo" }, "second desk: words written");
    await other.getByPlaceholder("0.00").first().fill("10000");
    await other.getByRole("button", { name: "Deposit USDT" }).click();
    // On the chain first: the checklist reloads the page, which would cut a deposit short.
    for (let i = 0; (await r(d.reservePool, ["backingOf", ["address"], "uint256"], [otherAddr])) === 0n; i++) {
      if (i === 60) throw new Error("the second desk's deposit never landed");
      await other.waitForTimeout(2000);
    }
    await expectChecklist(other, { backing: "done" }, "second desk: deposited");
    console.log("  " + sh("warp.sh", "twab"));
    await other.reload();
    await expectChecklist(other, { certified: "waiting" }, "second desk: average reached, business not checked");
    sh("approve-business.sh", otherAddr); // the business check, done by hand in real life
    await other.reload();
    await expectChecklist(other, { certified: "todo" }, "second desk: business approved");
    await other.getByRole("button", { name: "Evaluate" }).click();
    await expectChecklist(other, { certified: "done" }, "second desk: certified");
    const accept = async (page) => {
      await page.goto(`${BASE}/desk`);
      await page.getByRole("button", { name: "Start accepting" }).click();
      await page.getByRole("button", { name: "Stop accepting" }).waitFor({ timeout: 120_000 });
    };
    await accept(other);
    await accept(desk);

    /** 390px in fa and en (the run's locale last). */
    const both = async (page, path, name, open) => {
      const was = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      for (const loc of ["fa", "en"].filter((l) => l !== LOCALE).concat(LOCALE)) {
        await page.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, loc);
        await page.goto(`${BASE}${path}`);
        await open(page);
        await page.waitForTimeout(1500);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        if (wide > 390) throw new Error(`${name} (${loc}): horizontal scroll, ${wide}px`);
        await shot(page, `${name}-390-${loc}`);
      }
      await page.setViewportSize(was);
    };
    const connectAdmin = async (page) => {
      const connect = page.getByTestId("admin-browser-wallet");
      await connect.or(page.getByTestId("admin-suspend")).first().waitFor({ timeout: 60_000 });
      if (await connect.count()) await connect.first().click();
      await page.getByTestId("admin-suspend").waitFor({ timeout: 60_000 });
    };
    const openMove = async (page) => {
      await page.getByTestId("move-sarraf").waitFor({ timeout: 90_000 });
      const summary = page.getByTestId("move-sarraf").locator("summary");
      if (await summary.count()) await summary.click();
      await page.getByTestId("move-go").waitFor({ timeout: 60_000 });
    };
    const moveTo = async (addr) => {
      await phone2.goto(`${BASE}/`);
      await openMove(phone2);
      await phone2.getByTestId("move-to").selectOption(sarrafSlug(addr));
      await phone2.getByTestId("move-go").click();
      await until("left the old sarraf", async () => (await sarrafOf()) === zeroAddress);
    };
    /** Moving joins nothing: the member asks, the new desk approves. */
    const approve = async (page, addr) => {
      await phone2.goto(`${BASE}/`);
      await phone2.getByTestId("await-balance").waitFor({ timeout: 60_000 });
      await phone2.getByLabel(messages(LOCALE).v1c.yourName).fill("Sara Karimi");
      await phone2.getByRole("button", { name: messages(LOCALE).v1c.sendRequest }).click();
      await phone2.getByText(messages(LOCALE).v1c.requestSent).waitFor({ timeout: 60_000 });
      await page.goto(`${BASE}/desk/members`);
      await page.getByRole("button", { name: /Show requests|Show/ }).first().click();
      await page.getByText("Sara Karimi").first().waitFor({ timeout: 60_000 });
      await page.getByTestId("join-level").first().selectOption("1");
      await page.getByRole("button", { name: "Approve" }).first().click();
      await until("approved by the new sarraf", async () => (await sarrafOf()) === addr.toLowerCase());
    };

    const before = await held();
    await both(phone2, "/", "move-open", openMove);
    await moveTo(otherAddr);
    if ((await held()) !== before) throw new Error("the move changed what the member holds");
    console.log("  ✓ the member moved from a certified desk: same balance, sponsored, nobody's member yet");
    await both(phone2, "/", "moved-awaiting", async (page) => {
      await page.getByTestId("await-balance").waitFor({ timeout: 60_000 });
      await page.getByTestId("move-sarraf").waitFor({ timeout: 90_000 });
    });
    await approve(other, otherAddr);
    console.log("  ✓ the new desk approved the join request");

    const act = async (addr, button, reason) => {
      await adm.goto(`${BASE}/admin`);
      await connectAdmin(adm);
      await adm.getByTestId("admin-suspend-who").fill(addr);
      if (reason) await adm.getByTestId("admin-suspend-reason").fill(reason);
      await adm.getByTestId(button).click();
      await confirmAction(adm);
      await adm.getByTestId(button).waitFor({ state: "detached", timeout: 120_000 });
    };
    await adm.setViewportSize({ width: 390, height: 844 });
    await act(otherAddr, "admin-suspend-go", "Customers were not paid on time");
    await both(adm, "/admin", "suspend-admin", async (page) => {
      await connectAdmin(page);
      await page.getByTestId("admin-suspend-who").fill(otherAddr);
      await page.getByTestId("admin-suspend-state").waitFor({ timeout: 60_000 });
      await page.getByTestId("admin-suspend").scrollIntoViewIfNeeded();
    });
    const notice = (page) => page.getByTestId("desk-suspension").waitFor({ timeout: 90_000 });
    await both(other, "/desk", "suspend-desk-announced", notice);
    await both(phone2, "/", "suspend-member-announced", openMove);
    console.log("  " + sh("warp.sh", "7d"));
    await both(other, "/desk", "suspend-desk", notice);
    await both(phone2, "/", "suspend-member", openMove);
    await moveTo(deskAddr);
    await approve(desk, deskAddr);
    console.log("  ✓ suspended: the desk and the member see it, and the member moved away free");
    await act(otherAddr, "admin-unsuspend");
    console.log("  ✓ lifted at once");
    for (const p of [phone2, other, desk]) await p.addInitScript((l) => { try { localStorage.setItem("dovizir.locale", l); } catch {} }, LOCALE);
  }

  step("11. privacy: every member screen again, after orders, recovery and fees");
  await privacySweep(phone2, "new-phone");
  // The one place a member may read their own address, closed until asked for.
  await phone2.goto(`${BASE}/recovery`);
  const ownBox = phone2.getByTestId("own-address");
  if (await phone2.getByTestId("own-address-value").count()) throw new Error("the address is shown before the box is opened");
  await ownBox.locator("summary").click();
  await shot(phone2, "security-advanced-open");
  if ((await phone2.getByTestId("own-address-value").textContent()).toLowerCase() !== custAddr.toLowerCase()) throw new Error("Advanced shows another address");

  await dumpPersonas({ deskAddr, deskSlug: sarrafSlug(deskAddr), custAddr, handle, maintainerKeys: MAINTAINER_KEYS });
  finish(bal2 === 144_000_000n);
} catch (e) {
  if (e === DONE) { /* finish() already set the exit code */ } else {
  console.log(`\nFAILED: ${e.message.split("\n").slice(0, 4).join(" / ")}`);
  for (const p of browser.contexts().flatMap((c) => c.pages())) await shot(p, "failure").catch(() => {});
  process.exitCode = 1;
  }
} finally {
  await browser.close();
}
