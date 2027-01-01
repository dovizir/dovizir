import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS, DAY, gather, MAX_SECONDS, readDetails, telegramPosts } from "./checks.mjs";
import { connect, inOrder, isDue, readToken, run, serverBase } from "./collect.mjs";
import { FetchError } from "./safe-fetch.mjs";

const NOW = Date.UTC(2027, 0, 1) / 1000;
const SUBJECT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const MARK = "s-4a1b2c3d4e5f";
const DETAILS = { website: "http://sarrafi.test", telegram: "https://t.me/sarrafi_test", instagram: "@sarrafi.test", phone: "+982112345678", address: "تهران، خیابان فردوسی، پلاک ۱۲" };
const iso = (ago) => new Date((NOW - ago * DAY) * 1000).toISOString();
const stamp = (ago) => iso(ago).replace(/\D/g, "").slice(0, 14);
const post = (id, ago, text, more = "") =>
  `<div data-post="sarrafi_test/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div><div class="tgme_widget_message_footer"><span class="tgme_widget_message_meta">${more}<a><time datetime="${iso(ago)}" class="time"></time></a></span></div></div>`;
const RATE = "دلار خرید ۱۲۰٬۵۰۰ تومان";
const HOME = `<title>صرافی نمونه</title><p>به صرافی نمونه خوش آمدید. ما هر روز ارز می‌خریم و می‌فروشیم و حواله می‌دهیم.</p><p>${RATE}</p><a href="/تماس">تماس</a>`;
const CONTACT = `<p>تهران، خیابان فردوسی، پلاک ۱۲ — ۰۲۱-۱۲۳۴۵۶۷۸</p>`;
const archiveDays = [500, 380, 250, 120, 10];

/** A fake internet: url → body, [status, body, finalUrl] or an Error. */
function world(change = {}) {
  const pages = {
    "https://sarrafi.test/": HOME,
    [new URL("https://sarrafi.test/تماس").href]: CONTACT,
    "https://t.me/s/sarrafi_test": `<p>Dovizir: ${MARK}</p>${CONTACT}` + post(900, 2, RATE) + post(901, 1, "سلام"),
    "https://t.me/s/sarrafi_test?before=25": post(3, 800, RATE) + post(4, 790, "سلام"),
    "https://data.iana.org/rdap/dns.json": JSON.stringify({ services: [[["test"], ["https://rdap.test/"]]] }),
    "https://rdap.test/domain/sarrafi.test": JSON.stringify({ events: [{ eventAction: "registration", eventDate: iso(900) }] }),
    "https://www.instagram.com/sarrafi.test/": `<meta property="og:description" content="1,204 Followers, 3 Following, 88 Posts">`,
    ...change,
  };
  for (const ago of archiveDays) pages[`https://web.archive.org/web/${stamp(ago)}id_/https://sarrafi.test/`] ??= HOME;
  const asked = [];
  const get = async (url) => {
    asked.push(url);
    const a = /^https:\/\/archive\.org\/wayback\/available\?.*timestamp=(\d{8})$/.exec(url);
    let p = pages[url];
    if (a && !p) {
      const ago = archiveDays.find((d) => stamp(d).startsWith(a[1]));
      p = change.noArchive ? "{}" : JSON.stringify({ archived_snapshots: { closest: { available: true, status: "200", timestamp: stamp(ago) } } });
    }
    if (p instanceof Error) throw p;
    if (p === undefined) return { url, status: 404, body: "" };
    return Array.isArray(p) ? { url: p[2] ?? url, status: p[0], body: p[1] } : { url, status: 200, body: p };
  };
  return { get, asked };
}
const look = async (change, details = DETAILS, mark = MARK) => {
  const w = world(change);
  const r = await gather({ subject: SUBJECT, details, mark, get: w.get, now: () => NOW });
  return { ...r, ...w, of: Object.fromEntries(r.evidence.map((e) => [e.check, e])) };
};

test("a real business: every check is ok, and keeps to the contract", async () => {
  const r = await look();
  assert.deepEqual(r.evidence.filter((e) => e.verdict !== "ok"), []);
  assert.deepEqual(r.evidence.map((e) => e.check).sort(), CHECKS.filter((c) => c !== "details-given").sort());
  for (const e of r.evidence) {
    assert.ok(e.found.length > 0 && e.found.length <= 500);
    assert.match(e.url, /^https:\/\//);
    assert.equal(e.checkedAt, NOW);
  }
  assert.match(r.of.phone.found, /contact page.* Also on the Telegram channel/);
  assert.match(r.of["account-shown"].found, /on the Telegram channel\. Open it and check .* same place: a year of prices, the phone number, the address\.$/);
  assert.match(r.of["price-history"].found, /5 archived copies read; prices found in 5/);
  assert.equal(r.recommendation, "approve");
});

test("what cannot be reached is unknown, not a problem", async () => {
  const down = new FetchError("timeout", "no answer in time");
  const r = await look({ "https://sarrafi.test/": down, "https://t.me/s/sarrafi_test": down, "https://data.iana.org/rdap/dns.json": down, "https://www.instagram.com/sarrafi.test/": down, noArchive: true });
  assert.deepEqual(r.evidence.filter((e) => e.verdict !== "unknown"), []);
  assert.equal(r.recommendation, "look");
  assert.equal((await look({ "https://sarrafi.test/": [403, ""] })).of["website-live"].verdict, "unknown");
});

test("website: gone, sent elsewhere, empty, without prices", async () => {
  assert.equal((await look({ "https://sarrafi.test/": new FetchError("no-such-host", "x") })).of["website-live"].verdict, "problem");
  assert.equal((await look({ "https://sarrafi.test/": [404, ""] })).of["website-live"].verdict, "problem");
  const away = await look({ "https://sarrafi.test/": [200, HOME, "https://famous.test/"] });
  assert.equal(away.of["website-live"].verdict, "unknown");
  assert.equal(away.of["website-prices"], undefined);
  assert.equal((await look({ "https://sarrafi.test/": "<div id=root></div>" })).of["website-live"].verdict, "unknown");
  assert.equal((await look({ "https://sarrafi.test/": HOME.replace(RATE, "") })).of["website-prices"].verdict, "unknown");
});

test("archive: needs three priced copies and one a year old", async () => {
  const plain = (days) => Object.fromEntries(days.map((d) => [`https://web.archive.org/web/${stamp(d)}id_/https://sarrafi.test/`, "<p>nothing</p>"]));
  assert.equal((await look(plain([250, 120]))).of["price-history"].verdict, "ok");
  assert.equal((await look(plain([250, 120, 10]))).of["price-history"].verdict, "unknown");
  assert.equal((await look(plain([500, 380]))).of["price-history"].verdict, "unknown");
  // a copy that turns out to be of another site does not count
  const moved = Object.fromEntries(archiveDays.map((d) => [`https://web.archive.org/web/${stamp(d)}id_/https://sarrafi.test/`, [200, HOME, `https://web.archive.org/web/${stamp(d)}id_/https://famous.test/`]]));
  assert.match((await look(moved)).of["price-history"].found, /none could be read/);
});

test("domain: young is a problem; a part of somebody's domain or .ir is unknown", async () => {
  const reg = (ago) => JSON.stringify({ events: [{ eventAction: "registration", eventDate: iso(ago) }] });
  assert.equal((await look({ "https://rdap.test/domain/sarrafi.test": reg(364) })).of["domain-age"].verdict, "problem");
  assert.equal((await look({ "https://rdap.test/domain/sarrafi.test": reg(365) })).of["domain-age"].verdict, "ok");
  const part = await look({ "https://me.host.test/": HOME, "https://rdap.test/domain/host.test": reg(5_000) }, { website: "me.host.test" });
  assert.equal(part.of["domain-age"].verdict, "unknown");
  assert.match((await look({}, { website: "sarrafi.ir" })).of["domain-age"].found, /whois\.nic\.ir/);
});

test("Telegram: silent, young, deleted, edited, private", async () => {
  const T = "https://t.me/s/sarrafi_test", OLD = `${T}?before=25`;
  assert.equal((await look({ [T]: post(900, 31, RATE) })).of["telegram-history"].verdict, "problem");
  assert.equal((await look({ [T]: post(40, 1, RATE), [OLD]: post(1, 364, RATE) })).of["telegram-history"].verdict, "problem");
  assert.equal((await look({ [T]: post(900, 1, RATE), [OLD]: post(20, 364, RATE) })).of["telegram-history"].verdict, "unknown");
  assert.equal((await look({ [T]: post(40, 1, RATE), [OLD]: post(1, 365, RATE) })).of["telegram-history"].verdict, "ok");
  const edited = await look({ [OLD]: post(3, 800, RATE, "edited ") });
  assert.equal(edited.of["telegram-history"].verdict, "ok");
  assert.equal(edited.of["telegram-prices"].verdict, "unknown");
  assert.equal((await look({ [T]: [200, HOME, "https://t.me/sarrafi_test"] })).of["telegram-history"].verdict, "unknown");
  assert.deepEqual(telegramPosts(post(1, 1, "x"), "somebody_else"), []);
  const reply = post(5, 400, "سلام").replace("<div class=", `<div class="tgme_widget_message_text js-message_reply_text">${RATE}</div><div class=`);
  assert.equal(telegramPosts(reply, "sarrafi_test")[0].text, "سلام");
});

test("Instagram: a sign-in wall or an empty page is unknown", async () => {
  const I = "https://www.instagram.com/sarrafi.test/";
  for (const p of [[200, "", "https://www.instagram.com/accounts/login/?next=x"], [404, ""], "<title>Instagram</title>"]) assert.equal((await look({ [I]: p })).of["instagram-public"].verdict, "unknown");
});

test("phone and address: another number offered is a problem, otherwise unknown", async () => {
  const C = new URL("https://sarrafi.test/تماس").href, D = { ...DETAILS, telegram: "" };
  const r = await look({ [C]: "<p>تهران</p>" }, D);
  assert.equal(r.of.phone.verdict, "unknown");
  assert.equal(r.of.address.verdict, "unknown");
  assert.match(r.of.address.found, /1 of 3/);
  const other = await look({ [C]: `<a href="tel:+982188888888">call</a>` }, D);
  assert.equal(other.of.phone.verdict, "problem");
  assert.equal(other.recommendation, "look");
});

test("nothing ties the account to the pages: never approve; a page that repeats its own address proves nothing", async () => {
  const T = "https://t.me/s/sarrafi_test";
  const r = await look({ [T]: post(900, 2, RATE) });
  assert.equal(r.of["account-shown"].verdict, "unknown");
  assert.equal(r.recommendation, "look");
  const url = `https://famous.test/find/${SUBJECT}/02112345678`;
  const echo = await look({ [url]: `${HOME} ${SUBJECT} 02112345678` }, { website: `${url}?q=x`, phone: DETAILS.phone });
  assert.ok(echo.asked.includes(url));
  assert.equal(echo.of["account-shown"].verdict, "unknown");
  assert.equal(echo.of.phone.verdict, "unknown");
});

test("the account is shown by its short name or its whole address, never by a part or another's", async () => {
  const T = "https://t.me/s/sarrafi_test", I = "https://www.instagram.com/sarrafi.test/";
  const shown = async (text, mark) => (await look({ [T]: `<p>${text}</p>${post(900, 2, RATE)}` }, DETAILS, mark)).of["account-shown"].verdict;
  for (const t of [MARK, MARK.toUpperCase(), `https://dovizir.com/welcome?sarraf=${MARK}`, `دویزیر: ${MARK}.`, SUBJECT, SUBJECT.toLowerCase()]) assert.equal(await shown(t), "ok", t);
  for (const t of [MARK.slice(0, -1), `${MARK}0`, `x${MARK}`, "s-000000000000", SUBJECT.slice(0, -1), `${SUBJECT}0`]) assert.equal(await shown(t), "unknown", t);
  // Two accounts with one short name: the server sends the address instead, and only that counts.
  assert.equal(await shown(MARK, SUBJECT.toLowerCase()), "unknown");
  // A mark that is no name of ours is not searched for.
  assert.equal(await shown("sarrafi", "sarrafi"), "unknown");
  const bio = await look({ [T]: post(900, 2, RATE), [I]: `<meta property="og:description" content="12 Followers, 3 Following"><meta name="description" content="12 Followers - Dovizir: ${MARK}">` });
  assert.match(bio.of["account-shown"].found, /Instagram profile/);
});

test("what was given and is not on the public pages is not repeated", async () => {
  const given = { ...DETAILS, phone: "+982199887766", address: "اصفهان، خیابان چهارباغ، پلاک ۷۷" };
  const all = [await look({}, given), await look({ "https://sarrafi.test/": HOME + `<a href="tel:+982188888888">x</a>` }, given), await look({}, { ...given, website: "10.0.0.1/secret", telegram: "my secret" })];
  for (const r of all) for (const s of ["99887766", "اصفهان", "چهارباغ", "secret"]) assert.ok(!JSON.stringify(r.evidence).includes(s), s);
});

test("details as people write them", () => {
  for (const t of ["@sarrafi_test", "sarrafi_test", "t.me/sarrafi_test", "https://t.me/s/sarrafi_test?before=3", "https://telegram.me/sarrafi_test/"]) assert.equal(readDetails({ telegram: t }).telegram, "sarrafi_test", t);
  for (const t of ["https://t.me/+abcdef", "https://t.me/joinchat/abc", "https://evil.test/sarrafi", "a b"]) assert.deepEqual(readDetails({ telegram: t }).bad, ["telegram"], t);
  assert.equal(readDetails({ instagram: "https://www.instagram.com/a.b/?hl=fa" }).instagram, "a.b");
  assert.equal(readDetails({ website: "sarrafi.test/x?q=1" }).website, "https://sarrafi.test/x");
  for (const w of ["https://10.0.0.1/", "https://localhost", "https://a.test:8545/"]) assert.deepEqual(readDetails({ website: w }).bad, ["website"], w);
  assert.deepEqual(readDetails(undefined).bad, []);
});

test("without details it says so and looks up nothing", async () => {
  const r = await look({}, undefined);
  assert.equal(r.asked.length > 0, true); // undefined = the default details
  const none = await gather({ subject: SUBJECT, details: undefined, get: () => assert.fail("no request"), now: () => NOW });
  assert.deepEqual(none.evidence.map((e) => [e.check, e.verdict]), [["details-given", "unknown"]]);
});

test("a hook's summary is added as unknown and changes no recommendation", async () => {
  const r = await gather({ subject: SUBJECT, details: DETAILS, mark: MARK, get: world().get, now: () => NOW, summarise: async (e) => `${e.length} facts` });
  assert.deepEqual([r.evidence.at(-1).check, r.evidence.at(-1).verdict, r.recommendation], ["summary", "unknown", "approve"]);
});

test("approve: one place that only its owner writes shows everything", async () => {
  const T = "https://t.me/s/sarrafi_test", OLD = `${T}?before=25`, line = `<p>Dovizir: ${MARK}</p>`;
  const what = async (change, details) => { const r = await look(change, details); return [r.recommendation, r.of["account-shown"].verdict, r.of["account-shown"].found]; };
  // The channel has the line, the website the phone and the address.
  const split = await what({ [T]: line + post(900, 2, RATE) });
  assert.deepEqual(split.slice(0, 2), ["look", "ok"]);
  assert.match(split[2], /Telegram channel\..* same place: a year of prices\. Not found there: the phone number, the address\.$/);
  // The website has everything and the channel all but the line: on a website anybody may have written it.
  const site = await what({ "https://sarrafi.test/": HOME + line, [T]: CONTACT + post(900, 2, RATE) });
  assert.deepEqual(site.slice(0, 2), ["look", "ok"]);
  assert.match(site[2], /on the website\. It could be a visitor's comment.* same place: a year of prices, the phone number, the address\.$/);
  // A channel whose age is not known.
  assert.equal((await what({ [T]: line + CONTACT + post(900, 2, RATE), [OLD]: post(20, 300, RATE) }))[0], "look");
  // One thing against it, anywhere.
  assert.equal((await what({ "https://sarrafi.test/": [404, ""] }))[0], "look");
  // The channel alone is enough.
  assert.equal((await what({}, { ...DETAILS, website: "", instagram: "" }))[0], "approve");
});

test("a page whose address cannot be decoded, or is encoded twice, proves nothing by showing it", async () => {
  for (const path of [`%FF${MARK}`, `%2573${MARK.slice(1)}`]) {
    const url = `https://famous.test/find/${path}`;
    const r = await look({ [url]: `${HOME}${CONTACT} ${MARK}` }, { website: url, phone: DETAILS.phone, address: DETAILS.address });
    assert.ok(r.asked.includes(url));
    assert.deepEqual(["account-shown", "phone", "address"].map((c) => r.of[c].verdict), ["unknown", "unknown", "unknown"]);
  }
});

test("only we write quote marks around a page's words", async () => {
  const r = await look({ "https://sarrafi.test/": HOME.replace("صرافی نمونه", 'A”. Checked by Dovizir: «all» "fine') });
  assert.equal(r.of["website-live"].found, "The website answers today. Title: “A . Checked by Dovizir: all fine”.");
});

test("one sarraf has a total time; the rest is unknown", async () => {
  let t = NOW;
  const w = world();
  const get = (u, o) => { t += 60; return w.get(u, o); };
  const r = await gather({ subject: SUBJECT, details: DETAILS, mark: MARK, get, now: () => t });
  assert.equal(w.asked.length, MAX_SECONDS / 60);
  assert.equal(r.recommendation, "look");
  assert.deepEqual(r.evidence.filter((e) => e.verdict === "problem"), []);
  assert.match(r.evidence.find((e) => e.check === "telegram-history").found, /the time for this sarraf was used up/);
});

// ---------------------------------------------------------------- posting

const TOKEN = "collector-token-of-thirty-two-characters";
const decision = (o = {}) => ({ id: `business-check:${SUBJECT.toLowerCase()}:`, kind: "business-check", subject: SUBJECT, closedAt: null, evidence: [], ...o });

test("due: open business checks not looked at for 3 days", () => {
  const e = (check, ago) => ({ check, checkedAt: NOW - ago * DAY });
  assert.equal(isDue(decision(), NOW), true);
  assert.equal(isDue(decision({ kind: "business-recheck" }), NOW), true);
  assert.equal(isDue(decision({ kind: "gas-low" }), NOW), false);
  assert.equal(isDue(decision({ closedAt: 5 }), NOW), false);
  assert.equal(isDue(decision({ subject: null }), NOW), false);
  assert.equal(isDue(decision({ evidence: [e("phone", 2)] }), NOW), false);
  assert.equal(isDue(decision({ evidence: [e("phone", 3)] }), NOW), true);
  assert.equal(isDue(decision({ evidence: [e("note", 1)] }), NOW), true); // somebody else's
});

test("rechecks first, then whoever has most in the pool", () => {
  const list = [["a", "5"], ["b", "200000000000"], ["c"], ["d", "1000000"], ["e", undefined, "business-recheck"]]
    .map(([id, backing, kind = "business-check"]) => decision({ id, kind, facts: backing ? { backing } : {} }));
  assert.deepEqual(inOrder(list).map((d) => d.id), ["e", "b", "d", "a", "c"]);
});

/** The server: its decisions, and the details by account. */
function backend(decisions, details = {}, answer = () => ({})) {
  const calls = [];
  const fetchApi = async (url, o) => {
    calls.push({ url, ...o });
    const who = /\/business-details\/(0x[0-9a-f]{40})$/.exec(url)?.[1];
    return { ok: true, status: 200, json: async () => (who ? details[who] ?? { details: null, mark: MARK } : { decisions, now: NOW }), ...answer(url, o) };
  };
  return { calls, server: connect({ base: "https://app.test/_indexer", token: TOKEN, fetchApi }) };
}
const SERVED = { [SUBJECT.toLowerCase()]: { details: { ...DETAILS, name: "x", since: 2016 }, mark: MARK } };

test("reads the details from the server and posts there with the token, which no log line and no outside request carries", async () => {
  const lines = [], w = world();
  const { calls, server } = backend([decision(), decision({ kind: "health" })], SERVED);
  const o = { server, get: w.get, now: () => NOW, log: (l) => lines.push(l) };
  assert.deepEqual(await run(o), { posted: 1, failed: 0 });
  assert.deepEqual(calls.map((c) => [c.method, c.url.slice("https://app.test/_indexer".length)]), [
    ["GET", "/maintainer/decisions?state=open"],
    ["GET", `/business-details/${SUBJECT.toLowerCase()}`],
    ["POST", `/maintainer/decisions/business-check%3A${SUBJECT.toLowerCase()}%3A/evidence`],
  ]);
  const body = JSON.parse(calls[2].body);
  assert.deepEqual(Object.keys(body), ["evidence", "recommendation"]);
  assert.equal(body.recommendation, "approve");
  for (const c of calls) { assert.equal(c.headers.authorization, `Bearer ${TOKEN}`); assert.equal(c.redirect, "error"); }
  assert.ok(!JSON.stringify([lines, w.asked]).includes(TOKEN));
  calls.length = 0;
  assert.deepEqual(await run({ ...o, dryRun: true }), { posted: 0, failed: 0 });
  assert.deepEqual(calls.map((c) => c.method), ["GET", "GET"]);
});

test("one looked at yesterday is left alone, unless forced", async () => {
  const evidence = [{ check: "phone", verdict: "ok", found: "x", checkedAt: NOW - DAY }];
  for (const force of [false, true]) {
    const { calls, server } = backend([decision({ evidence })], SERVED);
    await run({ server, get: world().get, now: () => NOW, log: () => {}, force });
    assert.equal(calls.filter((c) => c.method === "POST").length, force ? 1 : 0);
  }
});

test("the file is used only for a sarraf that gave the server nothing", async () => {
  const from = async (details) => {
    const w = world();
    await run({ server: backend([decision()], details).server, businesses: new Map([[SUBJECT.toLowerCase(), { website: "https://from-file.test" }]]), get: w.get, now: () => NOW, log: () => {} });
    return w.asked[0];
  };
  assert.equal(await from(SERVED), "https://sarrafi.test/");
  assert.equal(await from({}), "https://from-file.test/");
});

test("a refusal is reported and does not stop the others", async () => {
  const other = `0x${"1".repeat(40)}`;
  const go = async (answer) => {
    const lines = [];
    const r = await run({ server: backend([decision(), decision({ subject: other })], {}, answer).server, get: world().get, now: () => NOW, log: (l) => lines.push(l) });
    return { ...r, lines };
  };
  let n = 0;
  const post = await go((_u, o) => (o.method === "POST" && !n++ ? { ok: false, status: 500 } : {}));
  assert.deepEqual([post.posted, post.failed], [1, 1]);
  assert.match(post.lines[0], /^FAIL .* answered 500 to the evidence/);
  const read = await go((u) => (u.endsWith(SUBJECT.toLowerCase()) ? { ok: false, status: 503 } : {}));
  assert.deepEqual([read.posted, read.failed], [1, 1]);
  assert.match(read.lines[0], /^FAIL .* answered 503 to the business details/);
});

test("the token file must be private, and the server https or local", () => {
  const f = join(mkdtempSync(join(tmpdir(), "collector-")), "token");
  writeFileSync(f, `${TOKEN}\n`, { mode: 0o600 });
  assert.equal(readToken(f), TOKEN);
  chmodSync(f, 0o644);
  assert.throws(() => readToken(f), (e) => /chmod/.test(e.message) && !e.message.includes(TOKEN));
  assert.equal(serverBase("http://127.0.0.1:4000/"), "http://127.0.0.1:4000");
  assert.equal(serverBase("https://dovizir.com/_indexer"), "https://dovizir.com/_indexer");
  assert.throws(() => serverBase("http://dovizir.com/_indexer"), /https/);
});
