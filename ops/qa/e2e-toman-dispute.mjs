#!/usr/bin/env node
// e2e-toman-dispute.mjs — toman disputes (stage 5) through the UI with virtual
// passkeys, on a LOCAL anvil stack (31337) of your own (never the live qa
// ports), set up as for e2e-toman-flow1.mjs:
//
//   export QA_HOME=<dir> ANVIL_PORT=… GUARD_PORT=… INDEXER_PORT=… BUNDLER_PORT=… WEB_PORT=… PUBLIC_ORIGIN=http://localhost:$WEB_PORT
//   ops/qa/deploy-v1.sh --fresh && ops/qa/publish-spa.sh   (TOMAN_KEEPER_KEY in $QA_HOME/secrets.env)
//   a caddy serving $QA_WWW with /_rpc, /_indexer and /_bundler on $WEB_PORT (e2e-origin.Caddyfile)
//   OUT=<dir> node ops/qa/e2e-toman-dispute.mjs $PUBLIC_ORIGIN
//
// Five certified desks: A (the customer's sarraf), B (the deal's sarraf, whose
// shop the customer sells at) and three judges who agree to judge on
// /desk/judge. Four flow-1 sales are marked sent, then each dispute runs to one
// ending:
//   1. give-way: the customer says the toman did not arrive (with a photo, after
//      the legal warning); the shop adds a note, then sends the hawala back. The
//      customer's account is at its limit by then, so the hawala waits in the
//      escrow, shows on the home screen and is taken there once there is room.
//   2. the first judge: the customer refuses one drawn judge (another is drawn);
//      the shop adds a photo; after the 24 hours of evidence the first judge
//      decides that half the toman arrived, with a written reason.
//   3. the second judge: the customer taps "Not received" while nobody can pay
//      for its step (the bundler is cut off): it signs, the server's key sends
//      it (its gas is measured); the first judge lets its 3 days pass; the
//      second decides that all of it arrived.
//   4. Undecided, then split: neither judge decides; the part is Undecided; the
//      shop signs a split (EIP-712), the customer accepts it on chain.
// And one sale without a dispute:
//   5. silence: the customer never answers a sale with a receipt and its
//      tracking code. The home screen of an app just opened says that a payment
//      waits and until when; one tap signs in and shows it. After 3 days the
//      keeper has no gas left: the shop releases the hawala itself, and its
//      books say that nobody confirmed this toman.
// A sixth sale then shows the keeper doing it by itself.
// After every ending the customer downloads the Persian evidence PDF; its
// records.json and embedded images are checked against the escrow (part state,
// amounts, reason, every Evidence hash, each image's keccak). Every new screen
// is shot at 360px in en and fa; member/shop pages are swept for addresses.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const pwReq = createRequire(process.env.PLAYWRIGHT_FROM ?? "/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");
const vreq = createRequire(new URL("../../services/indexer/package.json", import.meta.url));
const { createPublicClient, http, defineChain, parseAbi, keccak256, toBytes, toHex } = vreq("viem");
const { toCoinbaseSmartAccount, toWebAuthnAccount } = vreq("viem/account-abstraction");
const { privateKeyToAccount } = vreq("viem/accounts");
// The qa maintainer (deploy-v1.sh: anvil #2, a PUBLIC dev key) names the desks, as /admin does.
const MAINTAINER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const BASE = process.argv[2];
if (!BASE) throw new Error("usage: e2e-toman-dispute.mjs <baseUrl>");
const QA = new URL(".", import.meta.url).pathname;
const [CHAIN_ID, RPC, DEPLOYMENTS] = execFileSync("bash", ["-c", `source ${QA}env.sh >/dev/null && echo "$CHAIN_ID $ANVIL_RPC $QA_DEPLOYMENTS"`], { encoding: "utf8" }).trim().split(" ");
if (CHAIN_ID !== "31337") throw new Error("local anvil only");
for (const p of ["3000", "4000", "4337", "8545", "8645"]) if (new URL(BASE).port === p || RPC.endsWith(`:${p}`)) throw new Error(`refusing the live qa port ${p}`);
const OUT = process.env.OUT ?? "/tmp/e2e-toman-dispute";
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
  "function usedEvidence(bytes32) view returns (bool)",
  "function owed(address,uint256) view returns (uint256)",
  "function judgePoolSize() view returns (uint256)",
  "function dueAt(uint256,uint256) view returns (uint256)",
  "function partOf(uint256 id, uint256 partId) view returns ((uint256 amount, uint256 toPayee, address payer, address confirmer, address payee, uint8 state, uint64 since, uint64 disputedAt, uint8 reason, uint64 drawBlock, address judge1, address judge2, address refusedByPayer, address refusedByConfirmer))",
]);
const escrowEvents = parseAbi([
  "event PartStatus(uint256 indexed id, uint256 partId, uint8 state, address indexed by, bytes32 ref)",
  "event Evidence(uint256 indexed id, uint256 partId, address indexed by, bytes32 hash)",
  "event Disputed(uint256 indexed id, uint256 partId, address indexed by, uint8 reason, uint64 drawBlock)",
  "event PartClosed(uint256 indexed id, uint256 partId, uint256 toPayee, uint256 toOwner)",
]);
// The public anvil dev key #6 the README puts in TOMAN_KEEPER_KEY.
const KEEPER = (process.env.E2E_KEEPER ?? "0x976EA74026E726554dB657fA54763abd0C3a0aa9").toLowerCase();
const STATES = ["waiting", "sent", "confirmed", "disputed", "undecided", "closed"];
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

/** A distinct small PNG per use (a receipt or a photo proves one thing once, in every flow). */
let pngs = 0;
function png(label, rgb) {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const seed = ++pngs;
  const w = 240, h = 160, ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const stripe = ((x + y * seed) >> 4) % 2 === 0;
      const line = y > 20 + seed * 7 && y < 28 + seed * 7 && x > 20 && x < 220;
      rows.set(line ? [30, 30, 30] : stripe ? rgb : [250, 250, 245], y * (w * 3 + 1) + 1 + x * 3);
    }
  const f = `${OUT}/${label}-${seed}.png`;
  writeFileSync(f, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]));
  return f;
}

const TSX = `${QA}../../services/indexer/node_modules/.bin/tsx`;
const ZERO = `0x${"0".repeat(64)}`;
const NONE = "0x0000000000000000000000000000000000000000";
const mine = () => execFileSync("cast", ["rpc", "evm_mine", "--rpc-url", RPC], { encoding: "utf8" });
const part = (dealId) => read(DEP.tomanEscrow, "partOf", [BigInt(dealId), 0n]);
const bal = (a) => read(DEP.iouToken, "totalBalanceOf", [a]);
/** Until the keeper (or an app) has drawn this part's judges: blocks are mined so the committed block passes. */
async function drawn(dealId) {
  await until(async () => { mine(); const p = await part(dealId); return p.drawBlock === 0n && p.judge1 !== NONE; }, `judges drawn for deal ${dealId}`, 180_000);
  return part(dealId);
}
/** No bare Persian in English dispute screens: a Persian term only after its English one, in brackets. */
async function latinOnly(page, where) {
  const text = await page.locator("main").first().innerText();
  const bare = text.split("\n").filter((l) => /[\u0600-\u06FF]/.test(l.replace(/\([^)]*\)/g, "")));
  if (bare.length) problems.push(`${where} en: bare Persian: ${bare.slice(0, 3).join(" | ")}`);
}
async function shotDispute(page, name, ready, member = true) {
  await setLocale(page, "en");
  await page.locator(ready).first().waitFor();
  await latinOnly(page, name);
  await shot(page, name, ready, member);
}

/** The Persian evidence PDF, downloaded by `page`, checked against the escrow's own records. */
async function pdfMatches(page, dealId, want) {
  await page.getByTestId("dispute-pdf").waitFor();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("dispute-pdf").click()]);
  const file = `${OUT}/evidence-${dealId}-${want.tag}.pdf`;
  await dl.saveAs(file);
  const files = JSON.parse(execFileSync(TSX, [`${QA}evidence-pdf-files.mts`, file], { encoding: "utf8", maxBuffer: 64 << 20 }));
  const bytes = (f) => Buffer.from(f.base64, "base64");
  const recFile = files.find((f) => f.name === "records.json");
  const bad = (m) => problems.push(`PDF deal ${dealId} (${want.tag}): ${m}`);
  if (!recFile) return bad("no records.json attached");
  const rec = JSON.parse(bytes(recFile).toString("utf8"));
  const p = await part(dealId);
  const logs = (await pub.getLogs({ address: DEP.tomanEscrow, events: escrowEvents, args: { id: BigInt(dealId) }, fromBlock: 0n })).filter((l) => Number(l.args.partId) === 0);
  if (rec.escrow.address.toLowerCase() !== DEP.tomanEscrow.toLowerCase() || Number(rec.escrow.chainId) !== 31337) bad("escrow address or chain");
  if (String(rec.escrow.dealId) !== String(dealId) || Number(rec.escrow.partId) !== 0) bad(`deal/part ${rec.escrow.dealId}/${rec.escrow.partId}`);
  if (rec.part.state !== STATES[p.state]) bad(`state ${rec.part.state}, escrow ${STATES[p.state]}`);
  if (rec.part.usdt !== p.amount.toString()) bad(`amount ${rec.part.usdt}, escrow ${p.amount}`);
  if (Number(rec.part.reason) !== p.reason) bad(`reason ${rec.part.reason}, escrow ${p.reason}`);
  if (Number(rec.part.disputedAt) !== Number(p.disputedAt)) bad(`disputedAt ${rec.part.disputedAt}, escrow ${p.disputedAt}`);
  const disputed = logs.find((l) => l.eventName === "Disputed");
  if (!disputed || disputed.args.reason !== p.reason) bad("no Disputed event with the reason");
  const closed = logs.find((l) => l.eventName === "PartClosed");
  if (closed) {
    if (rec.part.toPayee !== closed.args.toPayee.toString() || rec.part.toOwner !== closed.args.toOwner.toString())
      bad(`division ${rec.part.toPayee}/${rec.part.toOwner}, escrow ${closed.args.toPayee}/${closed.args.toOwner}`);
  } else if (rec.part.toPayee !== null) bad("a division before the part closed");
  if (want.outcome !== undefined && rec.part.outcome !== want.outcome) bad(`outcome ${rec.part.outcome}, want ${want.outcome}`);
  if (want.toPayee !== undefined && (!closed || closed.args.toPayee !== want.toPayee)) bad(`escrow toPayee ${closed?.args.toPayee}, want ${want.toPayee}`);
  const fp = new Map(rec.fingerprints.map((f) => [f.hash.toLowerCase(), f]));
  for (const l of logs.filter((x) => x.eventName === "Evidence")) {
    const h = l.args.hash.toLowerCase();
    if (h === ZERO) continue;
    const f = fp.get(h);
    if (!f) bad(`evidence ${h.slice(0, 10)} on chain is not in the file`);
    else if (Number(f.block) !== Number(l.blockNumber)) bad(`evidence ${h.slice(0, 10)} at block ${f.block}, escrow ${l.blockNumber}`);
  }
  for (const f of rec.fingerprints) {
    if (f.check !== "ok") bad(`${f.kind} ${f.hash.slice(0, 10)}: ${f.check}`);
    if (f.kind === "reason") {
      if (!logs.some((l) => l.eventName === "PartStatus" && l.args.ref.toLowerCase() === f.hash.toLowerCase())) bad("the judge's reason is not the decision's ref on chain");
    } else if (!(await read(DEP.tomanEscrow, "usedEvidence", [f.hash]))) bad(`${f.kind} ${f.hash.slice(0, 10)} not recorded by the escrow`);
  }
  const images = files.filter((f) => /^(receipt|evidence)-\d+\./.test(f.name));
  for (const im of images) {
    const f = fp.get(keccak256(bytes(im)).toLowerCase());
    if (!f || f.check !== "ok") bad(`attached ${im.name}: its keccak is not a checked fingerprint`);
  }
  const imageFps = rec.fingerprints.filter((f) => f.kind === "receipt" || f.kind === "evidence");
  if (images.length !== imageFps.length) bad(`${images.length} images attached, ${imageFps.length} image fingerprints`);
  if (want.images !== undefined && images.length !== want.images) bad(`${images.length} images, want ${want.images}`);
  for (const c of rec.codes) if (c.check !== "ok") bad(`tracking code ${c.label}: ${c.check}`);
  if (!rec.codes.length) bad("no tracking code checked");
  const kinds = rec.steps.map((s) => s.kind);
  for (const k of want.steps ?? []) if (!kinds.includes(k)) bad(`no "${k}" step (${kinds.join(", ")})`);
  ok(`PDF ${file.split("/").pop()}: ${rec.steps.length} steps, ${rec.fingerprints.length} fingerprints (${images.length} images) match the escrow`);
  return file;
}

const browser = await chromium.launch({ args: (process.env.E2E_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean) });
await until(async () => (await fetch(`${BASE}/_indexer/sarrafs/certified`)).ok, "the indexer is up", 120_000);
try {
  step("setup: five sarrafs deposit and are certified; three agree to judge");
  const A = await deskUp(browser, "deskA");
  const B = await deskUp(browser, "deskB");
  const J = [await deskUp(browser, "deskJ1"), await deskUp(browser, "deskJ2"), await deskUp(browser, "deskJ3")];
  console.log("  " + sh("warp.sh", "twab"));
  await certify(A, "Sarafi Ferdowsi", 285_000, 287_000);
  await certify(B, "Sarafi Golestan", 290_000, 292_000);
  const judgeNames = ["Sarafi Hafez", "Sarafi Saadi", "Sarafi Attar"];
  for (const [i, j] of J.entries()) {
    await certify(j, judgeNames[i], 288_000, 291_000);
    j.name = judgeNames[i];
    await go(j.desk, "/desk/judge");
    await j.desk.locator("[data-testid=judging][data-on='0']").waitFor();
    if (i === 0) await shot(j.desk, "desk-judge-off", "[data-testid=judging]", false);
    await j.desk.getByTestId("judging-toggle").click();
    await j.desk.locator("[data-testid=judging][data-on='1']").waitFor({ timeout: 120_000 });
  }
  if ((await read(DEP.tomanEscrow, "judgePoolSize")) !== 3n) throw new Error("the judge pool is not 3");
  await shot(J[0].desk, "desk-judge-on", "[data-testid=judging][data-on='1']", false);
  const judgeBy = (addr) => J.find((j) => j.addr.toLowerCase() === addr.toLowerCase());
  ok("three judges in the pool");

  step("setup: a customer of A (name checked, 20 USDT, a card), a shop of B holding 20,000,000 toman");
  async function issue(addr, usdt) {
    const want = (await bal(addr)) + BigInt(usdt) * 1_000_000n;
    await A.desk.goto(`${BASE}/desk/counter`);
    await A.desk.getByPlaceholder("@handle / 0x…").fill(addr);
    await A.desk.getByPlaceholder("0.00").fill(String(usdt));
    await A.desk.getByRole("button", { name: "Send to customer" }).click();
    await until(async () => (await bal(addr)) >= want, `issue ${usdt} to the customer`);
  }
  const stamp = Date.now().toString(36).slice(-5);
  const { page: cust, addr: custAddr } = await member(browser, A, "customer", `sara-${stamp}`);
  const { page: shop, addr: shopAddr } = await member(browser, B, "shop", `corner-${stamp}`);
  await issue(custAddr, 20);
  await A.desk.goto(`${BASE}/desk/names`);
  await A.desk.getByTestId("names-who").fill(custAddr);
  await A.desk.getByTestId("names-name").fill("Sara Karimi");
  await A.desk.getByTestId("names-check").click();
  await A.desk.locator("[data-testid=names-status][data-checked='1']").waitFor();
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
  const code = await shop.getByTestId("rep-qr").getAttribute("data-code");
  if (!code) throw new Error("no QR code");
  await go(cust, "/my-cards");
  await cust.getByTestId("card-add").click().catch(() => {});
  await cust.getByTestId("card-number").fill(CARD);
  await cust.getByTestId("card-holder").fill("Sara Karimi");
  await cust.getByTestId("card-nickname").fill("Melli").catch(() => {});
  await cust.getByTestId("card-save").click();
  await cust.getByTestId("card-row").first().waitFor();
  ok(`customer ${custAddr} (A) · shop ${shopAddr} (B) · QR ${code}`);

  async function publishRates(d, buy, sell) {
    await d.desk.goto(`${BASE}/desk/rates`);
    await d.desk.getByLabel(/Buy rate \(Toman/).fill(String(buy));
    await d.desk.getByLabel(/Sell rate \(Toman/).fill(String(sell));
    await d.desk.getByRole("button", { name: "Sign & publish" }).click();
    await d.desk.getByText(/Published/).first().waitFor();
  }
  /** A 1 USDT sale at B's shop, paid and marked sent (receipt + کد پیگیری): its escrow deal id. */
  let sales = 0;
  async function saleSent() {
    await publishRates(B, 290_000, 292_000);
    await go(cust, `/sell-toman?rep=${code}`);
    // The terms fill in the most one can sell when they load: type the amount after them.
    await cust.locator("[data-testid=sell-terms]").getByText(/290,000/).first().waitFor();
    await cust.waitForTimeout(500);
    await cust.getByTestId("sell-amount").fill("1");
    await cust.getByTestId("sell-toman").getByText("290,000").waitFor();
    await cust.getByTestId("sell-request").click();
    const sale = cust.getByTestId("sale");
    await until(async () => ["accepted", "asking"].includes(await sale.getAttribute("data-state")), "the sale is requested");
    const saleUrl = new URL(cust.url()).pathname + new URL(cust.url()).search;
    if ((await sale.getAttribute("data-state")) === "asking") {
      await go(shop, "/representative");
      await shop.locator("[data-testid=rep-request][data-state=asking]").first().getByTestId("rep-accept").click();
      await cust.locator("[data-testid=sale][data-state=accepted]").waitFor();
    }
    await cust.getByTestId("sell-confirm").click();
    await cust.locator("[data-testid=sale][data-state=funded]").waitFor({ timeout: 120_000 });
    await go(shop, "/representative");
    const pay = shop.getByTestId("rep-pay").first();
    await pay.waitFor();
    await pay.getByTestId("rep-receipt-file").setInputFiles(png("receipt", [70, 130, 200]));
    await pay.getByTestId("rep-code").fill(`88765${String(++sales).padStart(4, "0")}`);
    await pay.getByTestId("rep-mark-sent").click();
    await cust.locator("[data-testid=sale][data-state=sent]").waitFor({ timeout: 120_000 });
    const dealId = await cust.getByTestId("problem-link").first().getAttribute("data-deal");
    if (!dealId) throw new Error("no problem link on the sent sale");
    return { dealId, saleUrl };
  }
  const dispute = (page, st) => page.locator(`[data-testid=dispute][data-state=${st}]`);
  /** The customer opens the dispute from its sale: the legal warning, a reason, maybe a photo. */
  async function openDispute(s, reason, photo, shots = false) {
    await go(cust, s.saleUrl);
    await cust.getByTestId("problem-link").first().click();
    await dispute(cust, "sent").waitFor();
    await cust.getByTestId("dispute-legal").waitFor();
    if (shots) await shotDispute(cust, "customer-dispute-open", "[data-testid=dispute-open]");
    await cust.getByTestId(`dispute-reason-${reason}`).check();
    if (photo) await cust.getByTestId("dispute-photo-file").setInputFiles(png("photo", [200, 90, 60]));
    if (await cust.getByTestId("dispute-go").isEnabled()) problems.push("the dispute can be opened before “I understand”");
    await cust.getByTestId("dispute-understand").check();
    await cust.getByTestId("dispute-go").click();
    await dispute(cust, "disputed").waitFor({ timeout: 120_000 });
    const p = await part(s.dealId);
    if (p.reason !== reason) throw new Error(`reason ${p.reason} on chain, want ${reason}`);
  }
  const shopView = async (s) => { await go(shop, `/toman-dispute?deal=${s.dealId}&part=0`); await shop.getByTestId("dispute").waitFor(); };
  const onChain = (page) => page.locator("[data-testid=dispute-evidence-item][data-on-chain='1']").count();
  async function addNote(page, text) {
    const before = await onChain(page);
    await page.getByTestId("dispute-add-note").fill(text);
    await page.getByTestId("dispute-add-go").click();
    await until(async () => (await onChain(page)) > before, "the note is on chain");
  }
  async function addPhoto(page) {
    const before = await onChain(page);
    await page.getByTestId("dispute-add-photo-file").setInputFiles(png("evidence", [60, 160, 90]));
    await page.getByTestId("dispute-add-go").click();
    await until(async () => (await onChain(page)) > before, "the photo is on chain");
  }
  async function judgeOpens(j, s) {
    await go(j.desk, "/desk/judge");
    const item = j.desk.locator(`[data-testid=dispute-item][data-deal="${s.dealId}"]`);
    await item.waitFor({ timeout: 60_000 });
    await item.click();
    await j.desk.locator("[data-testid=dispute][data-role=judge]").waitFor();
  }
  async function judgeDecides(j, arrived, why) {
    if (arrived === "all") await j.desk.getByTestId("decide-all").check();
    else {
      await j.desk.getByTestId("decide-part").check();
      await j.desk.getByTestId("decide-toman").fill(String(arrived));
    }
    await j.desk.getByTestId("decide-reason").fill(why);
    await j.desk.getByTestId("decide-go").click();
    await dispute(j.desk, "closed").waitFor({ timeout: 120_000 });
  }

  // ------------------------------------------------------------------ 1. give-way
  step("1. give-way: the customer disputes with a photo; the shop adds a note, then sends the hawala back");
  const s1 = await saleSent();
  await go(cust, s1.saleUrl);
  await shot(cust, "customer-sale-problem-link", "[data-testid=problem-link]");
  await openDispute(s1, 1, true, true);
  await shotDispute(cust, "customer-dispute-disputed", "[data-testid=dispute-judges]");
  await shopView(s1);
  await addNote(shop, "I paid at 10:42 from my Melli account; tracking code 887650001 is on my statement.");
  await shotDispute(shop, "shop-dispute-evidence", "[data-testid=dispute-give-way]");
  // Without saved recovery words an account holds less than 1,000. With 999 in it, 1 more cannot go in.
  await issue(custAddr, 980);
  await shop.getByTestId("give-way-sure").check();
  await shop.getByTestId("give-way-go").click();
  await dispute(shop, "closed").waitFor({ timeout: 120_000 });
  await shop.locator("[data-testid=dispute-result][data-by=payer-gave-way]").waitFor();
  const owed = () => read(DEP.tomanEscrow, "owed", [custAddr, BigInt(A.addr)]);
  await until(async () => (await owed()) === 1_000_000n && (await bal(custAddr)) === 999_000_000n, "the hawala waits for the customer");
  await go(cust, "/");
  await cust.getByTestId("toman-claim").waitFor();
  await shotDispute(cust, "customer-home-owed", "[data-testid=toman-claim]");
  await go(cust, `/toman-dispute?deal=${s1.dealId}&part=0`);
  await dispute(cust, "closed").waitFor();
  await shotDispute(cust, "customer-dispute-gave-way", "[data-testid=dispute-result]");
  await pdfMatches(cust, s1.dealId, { tag: "give-way", outcome: "payer-gave-way", toPayee: 0n, images: 2, steps: ["sent", "disputed", "evidence", "returned"] });
  ok("given way: 1 USDT waits for the customer");

  // ------------------------------------------------------------------ 2. first judge
  step("2. the first judge: a refusal, a photo, then judge 1 decides that half arrived");
  const s2 = await saleSent();
  // This sale made room: the hawala that waited goes in now.
  await go(cust, "/");
  await cust.getByTestId("toman-claim").click();
  await until(async () => (await owed()) === 0n && (await bal(custAddr)) === 999_000_000n, "the customer took what waited");
  await until(async () => (await cust.getByTestId("toman-claim").count()) === 0, "nothing waits any more");
  const b2 = await bal(B.addr);
  const c2 = await bal(custAddr);
  await openDispute(s2, 2, false);
  let p2 = await drawn(s2.dealId);
  const refused = p2.judge1;
  await cust.reload();
  await cust.locator("[data-testid=dispute-judge]").nth(1).waitFor();
  await shotDispute(cust, "customer-dispute-judges", "[data-testid=dispute-refuse-1]");
  await cust.getByTestId("dispute-refuse-1").click();
  await until(async () => (await part(s2.dealId)).refusedByConfirmer.toLowerCase() === refused.toLowerCase(), "the refusal is on chain");
  p2 = await drawn(s2.dealId);
  if ([p2.judge1, p2.judge2].some((a) => a.toLowerCase() === refused.toLowerCase())) problems.push("the refused judge was drawn again");
  for (const a of [p2.judge1, p2.judge2]) if (!judgeBy(a)) problems.push(`judge ${a} is not one of the three`);
  await cust.reload();
  await cust.getByText(/You refused/).waitFor();
  await shopView(s2);
  await addPhoto(shop);
  await go(B.desk, `/desk/judge?deal=${s2.dealId}&part=0`);
  await B.desk.locator("[data-testid=dispute][data-role=sarraf]").waitFor();
  await shot(B.desk, "desk-own-deal-dispute", "[data-testid=dispute-parties]", false);
  const j1 = judgeBy(p2.judge1);
  await judgeOpens(j1, s2);
  await j1.desk.getByTestId("dispute-not-your-turn").waitFor();
  console.log("  " + sh("warp.sh", String(24 * 3600 + 60)));
  await go(j1.desk, "/desk/judge");
  await shot(j1.desk, "desk-judge-list", `[data-testid=dispute-item][data-deal="${s2.dealId}"]`, false);
  await judgeOpens(j1, s2);
  await j1.desk.getByTestId("dispute-decide").waitFor();
  await shot(j1.desk, "desk-judge-decide", "[data-testid=dispute-decide]", false);
  await judgeDecides(j1, 145_000, "The shop's photo shows 145,000 toman paid, half of the 290,000; the customer's statement agrees.");
  await until(async () => (await bal(B.addr)) - b2 === 500_000n && (await bal(custAddr)) - c2 === 500_000n, "half to B, half back");
  await go(cust, `/toman-dispute?deal=${s2.dealId}&part=0`);
  await cust.locator("[data-testid=dispute-result][data-by=judge1]").waitFor();
  await cust.getByTestId("dispute-judge-reason").waitFor();
  await shotDispute(cust, "customer-dispute-judged", "[data-testid=dispute-result]");
  await pdfMatches(cust, s2.dealId, { tag: "judge1", outcome: "judge1", toPayee: 500_000n, images: 2, steps: ["disputed", "judge-refused", "judges-drawn", "evidence", "decided"] });
  ok(`judge 1 (${j1.name}) decided: 0.5 USDT to B, 0.5 back`);

  // ------------------------------------------------------------------ 3. second judge
  step("3. the second judge: “Not received” signed and sent by the server; judge 1 lets its turn pass");
  const s3 = await saleSent();
  const b3 = await bal(B.addr);
  await go(cust, s3.saleUrl);
  await shot(cust, "customer-not-received", "[data-testid=not-received]");
  await cust.route("**/_bundler/**", (r) => r.abort());
  await cust.getByTestId("not-received").click();
  await until(async () => { mine(); return (await part(s3.dealId)).state === 3; }, "the signed answer opened the dispute", 180_000);
  await cust.unroute("**/_bundler/**");
  const p3 = await drawn(s3.dealId);
  if (p3.reason !== 1) problems.push(`“Not received” with reason ${p3.reason}`);
  const opened = (await pub.getLogs({ address: DEP.tomanEscrow, events: escrowEvents, args: { id: BigInt(s3.dealId) }, fromBlock: 0n })).find((l) => l.eventName === "Disputed");
  if (opened?.args.by.toLowerCase() !== custAddr.toLowerCase()) problems.push("the signed answer is not recorded as the customer's");
  const sentBy = (await pub.getTransaction({ hash: opened.transactionHash })).from.toLowerCase();
  if (sentBy !== KEEPER) problems.push(`the signed answer was sent by ${sentBy}, not by the keeper`);
  const { gasUsed } = await pub.getTransactionReceipt({ hash: opened.transactionHash });
  console.log(`  the signed answer took ${gasUsed} gas`);
  if (gasUsed > 500_000n) problems.push(`the signed answer took ${gasUsed} gas: too near the server's limit (RELAY_GAS)`);
  await go(cust, `/toman-dispute?deal=${s3.dealId}&part=0`);
  await cust.locator("[data-testid=dispute-reason][data-reason='1']").waitFor();
  await shotDispute(cust, "customer-dispute-signed", "[data-testid=dispute-judges]");
  console.log("  " + sh("warp.sh", String(24 * 3600 + 3 * 86400 + 60)));
  const first = judgeBy(p3.judge1), second = judgeBy(p3.judge2);
  await judgeOpens(first, s3);
  await first.desk.getByTestId("dispute-not-your-turn").waitFor();
  await shot(first.desk, "desk-judge-turn-over", "[data-testid=dispute-not-your-turn]", false);
  await judgeOpens(second, s3);
  await judgeDecides(second, "all", "The receipt and the tracking code match the customer's card; all of the toman arrived.");
  await until(async () => (await bal(B.addr)) - b3 === 1_000_000n, "all to B");
  await go(cust, `/toman-dispute?deal=${s3.dealId}&part=0`);
  await cust.locator("[data-testid=dispute-result][data-by=judge2]").waitFor();
  await pdfMatches(cust, s3.dealId, { tag: "judge2", outcome: "judge2", toPayee: 1_000_000n, images: 1, steps: ["disputed", "judges-drawn", "decided"] });
  ok(`judge 2 (${second.name}) decided: 1 USDT to B`);

  // ------------------------------------------------------------------ 4. Undecided, then split
  step("4. Undecided: neither judge decides; the shop signs a split, the customer accepts it");
  const s4 = await saleSent();
  const b4 = await bal(B.addr);
  const c4 = await bal(custAddr);
  await openDispute(s4, 3, false);
  await drawn(s4.dealId);
  console.log("  " + sh("warp.sh", String(24 * 3600 + 6 * 86400 + 60)));
  await until(async () => { mine(); return (await part(s4.dealId)).state === 4; }, "the part is Undecided", 180_000);
  await go(cust, `/toman-dispute?deal=${s4.dealId}&part=0`);
  await dispute(cust, "undecided").waitFor();
  await shotDispute(cust, "customer-dispute-undecided", "[data-testid=dispute-undecided]");
  await shopView(s4);
  await dispute(shop, "undecided").waitFor();
  await shop.getByTestId("split-part").check();
  await shop.getByTestId("split-toman").fill("87000");
  await shop.locator("[data-testid=split-result][data-to-payee='300000']").waitFor();
  await shotDispute(shop, "shop-dispute-split", "[data-testid=split-result]");
  await shop.getByTestId("split-sign").click();
  await shop.locator("[data-testid=split-mine][data-to-payee='300000']").waitFor({ timeout: 120_000 });
  await cust.reload();
  await cust.locator("[data-testid=split-theirs][data-to-payee='300000']").waitFor({ timeout: 60_000 });
  await shotDispute(cust, "customer-dispute-split-offer", "[data-testid=split-theirs]");
  await cust.getByTestId("split-accept").click();
  await dispute(cust, "closed").waitFor({ timeout: 120_000 });
  await cust.locator("[data-testid=dispute-result][data-by=split]").waitFor();
  await until(async () => (await bal(B.addr)) - b4 === 300_000n && (await bal(custAddr)) - c4 === 700_000n, "0.3 to B, 0.7 back");
  await shotDispute(cust, "customer-dispute-split-done", "[data-testid=dispute-result]");
  await pdfMatches(cust, s4.dealId, { tag: "split", outcome: "split", toPayee: 300_000n, images: 1, steps: ["disputed", "undecided", "split"] });
  ok("split signed by both: 0.3 USDT to B, 0.7 back");

  // ------------------------------------------------------------------ 5. silence
  step("5. silence: no answer for 3 days; the keeper has no gas, so the shop releases the hawala");
  const s5 = await saleSent();
  const b5 = await bal(B.addr);
  // The chain is weeks ahead of this computer by now; the server gives people their own clock's time.
  const near = (at, want) => Math.abs(Number(at) - want) < 600;
  const release = Math.floor(Date.now() / 1000) + 3 * 86400;
  if ((await read(DEP.tomanEscrow, "dueAt", [BigInt(s5.dealId), 0n])) - (await part(s5.dealId)).since !== 259_200n) problems.push("dueAt is not 3 days after the part was marked sent");
  await go(cust, s5.saleUrl);
  const note = cust.getByTestId("silence-note").first();
  await until(async () => near(await note.getAttribute("data-release-at"), release), "the sale gives the release time");
  if ((await note.getAttribute("data-on-silence")) !== "release") problems.push("the sale does not say silence releases");
  await shot(cust, "customer-sale-silence", "[data-testid=silence-note]");
  await cust.goto(`${BASE}/`); // the app just opened: nobody is signed in
  const waits = cust.getByTestId("answers-waiting");
  await waits.waitFor({ timeout: 60_000 });
  if ((await waits.getAttribute("data-count")) !== "1") problems.push(`${await waits.getAttribute("data-count")} payments wait, want 1`);
  await until(async () => near(await waits.getAttribute("data-release-at"), release), "the home screen gives the release time before any sign-in");
  await shotDispute(cust, "customer-home-waiting", "[data-testid=answers-waiting]");
  await cust.getByTestId("answers-sign-in").click();
  await cust.locator(`[data-testid=awaiting-answer][data-deal="${s5.dealId}"]`).waitFor({ timeout: 30_000 });
  await shotDispute(cust, "customer-home-awaiting", "[data-testid=awaiting-answer]");
  console.log("  " + sh("warp.sh", String(3 * 86400 - 1800)));
  await sleep(40_000); // several keeper passes
  mine();
  if ((await part(s5.dealId)).state !== 1) problems.push("released before the 3 days ended");
  const gasOf = (wei) => execFileSync("cast", ["rpc", "anvil_setBalance", KEEPER, toHex(wei), "--rpc-url", RPC], { encoding: "utf8" });
  const keeperGas = await pub.getBalance({ address: KEEPER });
  gasOf(0n);
  await go(shop, "/representative");
  if (await shop.getByTestId("release-now").count()) problems.push("“Release now” before the 3 days ended");
  console.log("  " + sh("warp.sh", "1900"));
  await shop.getByTestId("release-now").first().waitFor();
  await shot(shop, "shop-release-now", "[data-testid=release-now]");
  await shop.getByTestId("release-now").first().click();
  await until(async () => { mine(); return (await part(s5.dealId)).state === 5; }, "the shop released it", 120_000);
  gasOf(keeperGas);
  await until(async () => (await bal(B.addr)) - b5 === 1_000_000n, "1 USDT to B");
  await shop.getByTestId("entry-unconfirmed").first().waitFor({ timeout: 60_000 });
  await shot(shop, "shop-books-unconfirmed", "[data-testid=entry-unconfirmed]");
  await go(cust, s5.saleUrl);
  await cust.locator("[data-testid=sale][data-state=done]").waitFor({ timeout: 60_000 });
  await until(async () => { await go(cust, "/"); return (await cust.getByTestId("awaiting-answer").count()) === 0; }, "nothing waits any more");
  ok("silence for 3 days: 1 USDT to B");

  step("6. the same with gas: the keeper releases it by itself");
  const s6 = await saleSent();
  console.log("  " + sh("warp.sh", String(3 * 86400 + 60)));
  await until(async () => { mine(); return (await part(s6.dealId)).state === 5; }, "the keeper released it", 180_000);
  await until(async () => (await bal(B.addr)) - b5 === 2_000_000n, "1 more USDT to B");
  ok("the keeper: 1 USDT to B");

  step("7. the lists: the customer's disputes, and “My disputes” on the home screen");
  await go(cust, "/toman-dispute");
  await cust.locator("[data-testid=dispute-item]").nth(3).waitFor();
  await shotDispute(cust, "customer-disputes-list", "[data-testid=dispute-item]");
  await go(cust, "/");
  await cust.getByTestId("home-disputes").waitFor({ timeout: 30_000 }).catch(() => problems.push("no “My disputes” on the home screen"));
} catch (e) {
  problems.push(`run: ${e.message.slice(0, 600)}`);
  let i = 0;
  for (const c of browser.contexts()) for (const p of c.pages()) await p.screenshot({ path: `${OUT}/fail-${++i}.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
if (problems.length) {
  console.log("\nTOMAN DISPUTE E2E FAILED");
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exitCode = 1;
} else console.log("\nTOMAN DISPUTE E2E OK");
