#!/usr/bin/env node
// ui-sweep.mjs — render every SPA route in every locale at a small-phone size
// (360x780), screenshot it, and flag the geometry/i18n bugs a DOM assertion
// misses: horizontal scroll, tap targets under 44 px, raw message keys, Latin
// words left in a non-English screen, and clipped (overflowing) text.
//
//   node ops/qa/ui-sweep.mjs <baseUrl> [--out DIR] [--personas FILE]
//        [--locales fa,en] [--only <route regexp>] [--sheets]
//
// --personas: the file e2e-browser.mjs writes with E2E_PERSONA_DUMP at the end
// of a good run (a HOLD=1 dress rehearsal keeps that stack up). The sweep then
// signs back in as the desk and the recovered member (virtual passkeys
// restored), and as the maintainer (the rehearsal's anvil dev key, injected as
// a browser wallet, never printed). Without it only the signed-out screens run.
// Writes DIR/<persona>__<route>__<locale>.png, DIR/report.json, and with
// --sheets one contact sheet per screen (all locales side by side).
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const pwReq = createRequire("/home/dovizir/tools/pw/package.json");
const { chromium } = pwReq("playwright-core");

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const BASE = args[0] && !args[0].startsWith("--") ? args[0].replace(/\/$/, "") : "http://localhost:3200";
const OUT = opt("--out", "./ui-sweep");
const PERSONAS = opt("--personas", null);
const LOCALES = opt("--locales", "fa,en,fa-AF,ar,ur,ckb,ps,tr").split(",");
const ONLY = opt("--only", null) ? new RegExp(opt("--only")) : null;
const SHEETS = args.includes("--sheets");
const VIEW = { width: 360, height: 780 };
mkdirSync(OUT, { recursive: true });

const dump = PERSONAS ? JSON.parse(readFileSync(PERSONAS, "utf8")) : null;

// [persona, route, label, optional action(page) run after load]
const anon = [
  ["anon", "/welcome", "welcome"],
  ["anon", `/welcome?sarraf=${dump?.deskAddr ?? "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"}`, "welcome-invite"],
  ["anon", "/", "home-signed-out"],
  ["anon", "/help", "help"],
  ["anon", "/no-such-page", "not-found"],
  ["anon", "/orders/does-not-exist", "order-missing"],
];
const member = [
  ["member", "/", "home"],
  ["member", "/pay", "send"],
  ["member", `/pay?to=${dump?.deskAddr ?? ""}&amount=5`, "send-prefilled"],
  ["member", "/receive", "receive"],
  ["member", "/cash-in", "cash-in"],
  ["member", "/cash-out", "cash-out"],
  ["member", "/redeem", "redeem"],
  ["member", "/rates", "rates"],
  ["member", "/security", "security"],
  ["member", "/orders", "orders"],
  ["member", "/help", "help"],
];
const desk = [
  ["desk", "/desk", "desk-home"],
  ["desk", "/desk/members", "desk-members"],
  ["desk", "/desk/counter", "desk-counter"],
  ["desk", "/desk/rates", "desk-rates"],
  ["desk", "/desk/rfq", "desk-rfq"],
  ["desk", "/desk/orders", "desk-orders"],
  ["desk", "/desk/recovery", "desk-recovery"],
  ["desk", "/desk/ledger", "desk-ledger"],
  ["desk", "/desk/help", "desk-help"],
];
// A brand-new desk wallet: the first-run checklist, the deposit, nothing done.
const fresh = [
  ["fresh", "/desk", "desk-new-checklist"],
  ["fresh", "/desk/members", "desk-new-members"],
];
const admin = [
  ["admin", "/admin", "admin"],
  ["admin", "/admin?tab=ops", "admin-ops"],
];
const SCREENS = [...anon, ...(dump ? [...member, ...desk, ...admin] : []), ...fresh].filter(([, r, l]) => !ONLY || ONLY.test(l) || ONLY.test(r));

const browser = await chromium.launch({ args: ["--ignore-certificate-errors"] });
const origin = new URL(BASE).origin;

async function context(name) {
  const p = dump?.personas?.[name === "member" ? "new-phone" : name];
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 1, serviceWorkers: "block", ignoreHTTPSErrors: true,
    storageState: p?.storage, reducedMotion: "reduce" });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal",
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  for (const c of p?.credentials ?? []) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: c });
  // The locale under test comes from a cookie the sweep sets (an init script
  // cannot be removed, and an evaluate races the app's own redirects).
  await ctx.addInitScript(() => { const m = document.cookie.match(/(?:^|; )sweep_locale=([^;]+)/); if (m) localStorage.setItem("dovizir.locale", m[1]); });
  await setLocale(ctx, "en");
  if (name === "admin") await injectWallet(page);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 160)));
  page.setDefaultTimeout(20_000);
  return { ctx, page, errors };
}

const setLocale = (ctx, l) => ctx.addCookies([{ name: "sweep_locale", value: l, url: origin }]);
async function injectWallet(page) {
  const { privateKeyToAccount } = createRequire(new URL("../../services/indexer/package.json", import.meta.url))("viem/accounts");
  const key = execFileSync("bash", ["-c", `source "${dump.maintainerKeys}" && printf %s "$MAINTAINER_KEY"`], { encoding: "utf8" });
  const acct = privateKeyToAccount(key);
  const chainId = JSON.parse(readFileSync(dump.deployment, "utf8")).chainId ?? 42220;
  const rpc = `${origin}/_rpc`;
  await page.exposeFunction("__dvzEth", async (method, params) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [acct.address];
    if (method === "eth_chainId") return "0x" + Number(chainId).toString(16);
    if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
    if (method === "wallet_requestPermissions" || method === "wallet_getPermissions") return [{ parentCapability: "eth_accounts" }];
    if (method === "eth_signTypedData_v4") {
      const td = JSON.parse(params[1]);
      const { EIP712Domain: _d, ...types } = td.types;
      return acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
    }
    if (method === "personal_sign") return acct.signMessage({ message: { raw: params[0] } });
    const res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  });
  await page.addInitScript(() => {
    const ls = {};
    window.ethereum = { isMetaMask: true, request: ({ method, params }) => window.__dvzEth(method, params ?? []),
      on: (e, f) => { (ls[e] ??= []).push(f); }, removeListener: (e, f) => { ls[e] = (ls[e] ?? []).filter((x) => x !== f); } };
  });
}

/** In-page audit. Pure DOM; returns findings for one rendered screen. */
function audit(locale) {
  const doc = document.documentElement;
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05; };
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}[${(el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim().replace(/\s+/g, " ").slice(0, 40)}]`;
  const out = { overflow: doc.scrollWidth - doc.clientWidth, small: [], raw: [], latin: [], clipped: [], wide: [] };
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    const scroller = (e) => { for (let p = e.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return true; return false; };
    if (r.right > doc.clientWidth + 1 || r.left < -1) if (vis(el) && getComputedStyle(el).position !== "fixed" && !scroller(el)) out.wide.push(name(el));
  }
  // Tap targets (WCAG 2.5.8 inline-link exception: links inside running text).
  for (const el of document.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=switch], [role=tab], label:has(input[type=checkbox]), label:has(input[type=radio])")) {
    if (!vis(el)) continue;
    if (el.matches("input[type=checkbox], input[type=radio]") && el.closest("label")) continue;
    if (el.tagName === "A" && el.closest("p, li") && !el.matches("[class*=rounded]")) continue;
    const r = el.getBoundingClientRect();
    // A ::after hit-area extender (after:absolute after:-inset-N) counts.
    const af = getComputedStyle(el, "::after");
    const pad = af.content !== "none" && af.position === "absolute" ? -2 * Math.min(0, parseFloat(af.top) || 0) : 0;
    if (r.height + pad < 43.5 || r.width + pad < 43.5) out.small.push(`${name(el)} ${Math.round(r.width)}x${Math.round(r.height)}`);
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const LATIN_OK = /^(USDT|USD|CELO|IRR|AFN|PKR|IQD|TRY|EUR|AED|Dovizir|QR|ID|KYC|OK|Tron|TRC|TRC20|ERC20|Celo|Tether|IBAN|SHEBA|PIN|SMS|dvzkey|PWA|iOS|Android|Chrome|Safari|Face|Touch|Google|Apple|Samsung|Firefox|Golestan|Exchange|Sara|Karimi|shop|http|https|www|com|localhost|wallet|Bearer)$/i;
  for (let n; (n = walker.nextNode()); ) {
    const t = n.textContent.trim();
    if (!t) continue;
    const el = n.parentElement;
    if (!el || !vis(el) || el.closest("script,style,[aria-hidden=true],.font-mono,code,[data-sweep-skip]")) continue;
    if (/^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9_]+)+$/.test(t) && !/\.(com|org|png)$/.test(t)) out.raw.push(t);
    if (locale !== "en" && locale !== "tr") {
      const words = (t.match(/[A-Za-z]{3,}/g) ?? []).filter((w) => !LATIN_OK.test(w));
      if (words.length && !/0x[0-9a-f]{4}/i.test(t) && !/^@/.test(t) && !el.closest("[dir=ltr] .font-mono, input, textarea")) out.latin.push(t.slice(0, 60));
    }
  }
  for (const el of document.querySelectorAll("body *")) {
    if (!vis(el) || !el.childNodes.length || ![...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim())) continue;
    const s = getComputedStyle(el);
    if (el.clientWidth > 2 && (s.overflowX === "hidden" || s.overflowX === "clip" || s.textOverflow === "ellipsis") && el.scrollWidth > el.clientWidth + 2) out.clipped.push(name(el));
  }
  for (const k of ["small", "raw", "latin", "clipped", "wide"]) out[k] = [...new Set(out[k])].slice(0, 12);
  return out;
}

const report = [];
const byPersona = Object.groupBy ? Object.groupBy(SCREENS, (s) => s[0]) : SCREENS.reduce((a, s) => ((a[s[0]] ??= []).push(s), a), {});
for (const [who, screens] of Object.entries(byPersona)) {
  const { ctx, page, errors } = await context(who);
  if (who === "fresh") {
    // A brand-new desk: create a passkey wallet without an invite (counterfactual, no tx).
    await page.goto(`${BASE}/welcome`);
    await page.getByRole("button", { name: "Continue without an invite" }).click();
    await page.getByRole("button", { name: "Create my wallet" }).click();
    await page.getByText("Your wallet is ready!").waitFor({ timeout: 60_000 }).catch(() => {});
  }
  if (who === "admin") {
    await page.goto(`${BASE}/admin`);
    await page.getByRole("button", { name: /browser \/ hardware wallet/ }).click().catch(() => {});
  }
  for (const locale of LOCALES) {
    await setLocale(ctx, locale);
    for (const [, route, label] of screens) {
      errors.length = 0;
      await page.goto(`${BASE}${route}`, { waitUntil: "load", timeout: 25_000 }).catch(() => {});
      // Pages poll the indexer, so "networkidle" may never come: wait for quiet, at most 6 s.
      await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
      await page.waitForTimeout(1200);
      if (who === "admin") {
        const w = page.getByTestId("admin-browser-wallet");
        if (await w.isVisible().catch(() => false)) { await w.click(); await page.waitForTimeout(2500); }
      }
      if (who === "admin" && /ops/.test(route)) {
        const signIn = page.getByTestId("ops-signin").getByRole("button");
        if (await signIn.isVisible().catch(() => false)) { await signIn.click(); await page.getByTestId("ops-dashboard").waitFor({ timeout: 30_000 }).catch(() => {}); }
      }
      const f = `${OUT}/${who}__${label}__${locale}.png`;
      await page.screenshot({ path: f, fullPage: true });
      const settle = async (fn, arg) => { for (let i = 0; ; i++) { try { return await page.evaluate(fn, arg); } catch (e) { if (i > 3) throw e; await page.waitForTimeout(800); } } };
      const a = await settle(audit, locale);
      const dir = await settle(() => document.documentElement.dir);
      report.push({ who, route, label, locale, dir, file: f, errors: [...errors], ...a });
      const flags = [a.overflow > 1 && `scroll+${a.overflow}`, a.small.length && `small×${a.small.length}`, a.raw.length && `raw×${a.raw.length}`,
        a.latin.length && `latin×${a.latin.length}`, a.clipped.length && `clip×${a.clipped.length}`, errors.length && `err×${errors.length}`].filter(Boolean);
      console.log(`${who.padEnd(6)} ${label.padEnd(22)} ${locale.padEnd(5)} ${dir} ${flags.join(" ") || "clean"}`);
    }
  }
  await ctx.close();
}
writeFileSync(`${OUT}/report.json`, JSON.stringify(report, null, 1));

if (SHEETS) {
  // One sheet per screen: every locale side by side, top 1400 px of each.
  const sheet = await (await browser.newContext({ viewport: { width: 4 * 372, height: 1500 } })).newPage();
  const labels = [...new Set(report.map((r) => `${r.who}__${r.label}`))];
  for (const l of labels) {
    for (const [i, part] of [LOCALES.slice(0, 4), LOCALES.slice(4)].entries()) {
      if (!part.length) continue;
      const imgs = part.map((loc) => `<figure><figcaption>${loc}</figcaption><img src="data:image/png;base64,${readFileSync(`${OUT}/${l}__${loc}.png`).toString("base64")}"></figure>`).join("");
      await sheet.setContent(`<style>body{margin:0;display:flex;gap:12px;background:#888;font:14px sans-serif}figure{margin:0;width:360px;height:1480px;overflow:hidden;background:#fff}figcaption{background:#000;color:#fff;padding:2px}img{width:360px;display:block}</style>${imgs}`);
      await sheet.waitForTimeout(150);
      await sheet.screenshot({ path: `${OUT}/sheet__${l}__${i}.png` });
    }
  }
}
await browser.close();
const bad = report.filter((r) => r.overflow > 1 || r.raw.length || r.errors.length);
console.log(`\nui-sweep: ${new Set(report.map((r) => r.label)).size} screens × ${LOCALES.length} locales = ${report.length} renders; ${bad.length} with scroll/raw-key/page-error`);
