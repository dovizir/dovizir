// checks.mjs — the evidence for one money exchanger. Each check answers
//   ok       the page itself shows it
//   problem  the page itself shows the opposite
//   unknown  everything else: not found, not reachable, not given
// and says in plain words what was seen, no more. A blocked or slow page is
// "unknown", never "problem": many Iranian sites refuse visitors from abroad.
import { checkUrl, FetchError } from "./safe-fetch.mjs";
import { clean, findAddress, findPhone, findPrices, htmlToText, links, normalise, phoneLinks, words } from "./text.mjs";

export const DAY = 86_400;
export const YEAR = 365 * DAY;
/** A channel or capture this recent counts as "now". */
const FRESH = 30 * DAY;
/** Looking up one sarraf takes no longer than this (and the request then running); what is left is "unknown". */
export const MAX_SECONDS = 240;

/** Every `check` name this program can post; the app has the words for them. */
export const CHECKS = [
  "details-given", "website-live", "website-prices", "website-history", "price-history", "domain-age",
  "telegram-history", "telegram-prices", "instagram-public", "phone", "address", "account-shown",
];

const day = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const daysAgo = (t, now) => Math.floor((now - t) / DAY);
const bare = (host) => host.replace(/^www\./, "");
const sameSite = (a, b) => bare(a) === bare(b);
/** A page's own words, between quote marks that only we write. */
const quoted = (s) => `“${s.replace(/["“”„‟«»＂″]/g, " ").replace(/\s+/g, " ").trim()}”`;
const quote = (list) => list.map(quoted).join(", ");

// ---------------------------------------------------------------- input

const handleOf = (raw, hosts, re) => {
  let s = String(raw ?? "").trim();
  const m = /^(?:https?:\/\/)?(?:www\.)?([a-z.]+)\/(?:s\/)?@?([^/?#]+)\/?(?:[?#].*)?$/i.exec(s);
  if (m) { if (!hosts.includes(m[1].toLowerCase())) return null; s = m[2]; }
  s = s.replace(/^@/, "");
  return re.test(s) ? s : null;
};

/** What the sarraf gave → what can be looked up. A field that makes no sense is listed in `bad`. */
export function readDetails(raw) {
  const given = (k) => (typeof raw?.[k] === "string" && raw[k].trim() ? raw[k].trim().slice(0, 500) : null);
  const d = { website: null, telegram: null, instagram: null, phone: given("phone"), address: given("address"), bad: [] };
  if (given("website")) {
    const s = given("website");
    try {
      const u = checkUrl(/^https?:\/\//i.test(s) ? s.replace(/^http:/i, "https:") : `https://${s}`);
      u.search = ""; // a search page would repeat whatever its address says
      d.website = u.href;
    } catch { d.bad.push("website"); }
  }
  if (given("telegram") && !(d.telegram = handleOf(given("telegram"), ["t.me", "telegram.me"], /^[a-z]\w{3,31}$/i))) d.bad.push("telegram");
  if (given("instagram") && !(d.instagram = handleOf(given("instagram"), ["instagram.com"], /^[a-z0-9._]{1,30}$/i))) d.bad.push("instagram");
  return d;
}

// ---------------------------------------------------------------- website

const CONTACT = /contact|about|tamas|darbare|تماس|درباره|iletisim|hakkimizda/i;

async function website(url, get, add) {
  let r;
  try { r = await get(url); } catch (e) {
    const gone = e.code === "no-such-host" || e.code === "private-address";
    add("website-live", gone ? "problem" : "unknown", `The website could not be read: ${e.message}.`, url);
    return [];
  }
  const host = new URL(url).hostname;
  const last = new URL(r.url).hostname;
  if (!sameSite(host, last)) {
    add("website-live", "unknown", `${host} sends visitors on to another site, ${last}. That site was not judged.`, url);
    return [];
  }
  if (r.status !== 200) {
    const gone = r.status === 404 || r.status === 410;
    add("website-live", gone ? "problem" : "unknown", gone ? `The website answers that this page does not exist (${r.status}).` : `The website refused or failed (${r.status}). It may not accept visitors from abroad.`, url);
    return [];
  }
  const text = htmlToText(r.body);
  const title = htmlToText(/<title[^>]{0,200}>([^<]{0,300})/i.exec(r.body)?.[1] ?? "");
  if (text.length < 80) add("website-live", "unknown", `The website answers, but its page has almost no text without running its programs. Title: ${quoted(title)}.`, r.url);
  else add("website-live", "ok", `The website answers today. Title: ${quoted(title)}.`, r.url);
  const pages = [{ source: "website", url: r.url, asked: url, name: "the website", html: r.body, text }];

  // Phone and address are often only on a contact page: read at most two more.
  const more = new Set();
  for (const h of links(r.body)) {
    if (more.size >= 2) break;
    let u;
    try { u = checkUrl(new URL(h, r.url).href); } catch { continue; }
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* as it is */ }
    if (sameSite(u.hostname, last) && CONTACT.test(path) && u.href !== r.url) more.add(u.href);
  }
  for (const u of more) {
    try {
      const p = await get(u, { hosts: [bare(last), `www.${bare(last)}`, last] });
      if (p.status === 200) pages.push({ source: "website", url: p.url, asked: u, name: "the website's contact page", html: p.body, text: htmlToText(p.body) });
    } catch { /* an extra page; its absence says nothing */ }
  }
  const prices = findPrices(text);
  if (prices.length) add("website-prices", "ok", `Prices on the page today: ${quote(prices)}.`, r.url);
  else add("website-prices", "unknown", "No currency price was found in the page's text. It may be drawn by a program or be a picture.", r.url);
  return pages;
}

// ---------------------------------------------------------------- web archive

const stampTime = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14)) / 1000;

async function archive(url, get, add, now) {
  const u = new URL(url);
  const shown = `https://web.archive.org/web/*/${u.href}`;
  const stamps = new Set();
  let failed = 0;
  // The copy nearest to five moments over more than a year.
  const moments = [500, 380, 250, 120, 10];
  for (const ago of moments) {
    try {
      const at = new Date((now - ago * DAY) * 1000).toISOString().slice(0, 10).replaceAll("-", "");
      const r = await get(`https://archive.org/wayback/available?url=${encodeURIComponent(u.host + u.pathname)}&timestamp=${at}`, { hosts: ["archive.org"] });
      if (r.status !== 200) { failed++; continue; }
      const c = JSON.parse(r.body)?.archived_snapshots?.closest;
      if (c?.available === true && String(c.status) === "200" && /^\d{14}$/.test(c.timestamp) && stampTime(c.timestamp) <= now) stamps.add(c.timestamp);
    } catch { failed++; }
  }
  const copies = [...stamps].sort();
  if (!copies.length) {
    const why = failed === moments.length ? "The web archive did not answer." : "The web archive has no copy of this page. It does not keep every site.";
    add("website-history", "unknown", why, shown);
    add("price-history", "unknown", why, shown);
    return;
  }
  const link = (s) => `https://web.archive.org/web/${s}/${u.href}`;
  const old = now - stampTime(copies[0]) >= YEAR;
  add("website-history", old ? "ok" : "unknown",
    `Copies of this address in the web archive, of those looked up: ${copies.map((s) => day(stampTime(s))).join(", ")}.${old ? "" : " None of these is a year old."} A copy does not say who owned the site then.`, link(copies[0]));

  const read = [], priced = [];
  let sample = "";
  for (const s of copies) {
    try {
      const r = await get(`https://web.archive.org/web/${s}id_/${u.href}`, { hosts: ["web.archive.org"] });
      const m = /^https:\/\/web\.archive\.org\/web\/(\d{14})id_\/https?:\/\/([^/:?#]+)/i.exec(r.url);
      if (r.status !== 200 || !m || !sameSite(m[2], u.hostname) || read.includes(m[1])) continue;
      read.push(m[1]);
      const p = findPrices(htmlToText(r.body), 1);
      if (p.length) { priced.push(m[1]); sample ||= p[0]; }
    } catch { /* counted as not read */ }
  }
  const proven = priced.length >= 3 && now - stampTime([...priced].sort()[0]) >= YEAR;
  add("price-history", proven ? "ok" : "unknown",
    read.length === 0 ? "The web archive has copies, but none could be read now."
      : `${read.length} archived copies read; prices found in ${priced.length}${priced.length ? `: ${[...priced].sort().map((s) => day(stampTime(s))).join(", ")}. Oldest example: ${quoted(sample)}` : ""}.`,
    link([...priced].sort()[0] ?? copies[0]));
}

// ---------------------------------------------------------------- domain age

async function domainAge(url, get, add, now) {
  const host = bare(new URL(url).hostname);
  const tld = host.split(".").at(-1);
  const unknown = (why, link) => add("domain-age", "unknown", why, link);
  let server;
  try {
    const r = await get("https://data.iana.org/rdap/dns.json", { hosts: ["data.iana.org"] });
    server = JSON.parse(r.body).services.find(([tlds]) => tlds.includes(tld))?.[1].find((s) => s.startsWith("https://"));
  } catch { return unknown("The list of domain registries could not be read."); }
  if (!server) return unknown(`The registry of .${tld} does not publish registration dates in a form this program can read.${tld === "ir" ? " Look it up by hand at whois.nic.ir." : ""}`);
  // The whole name first, then without its left part: the first known name is the registered one.
  const labels = host.split(".");
  for (let i = 0; i < Math.min(3, labels.length - 1); i++) {
    const name = labels.slice(i).join(".");
    const link = `${server.replace(/\/?$/, "/")}domain/${encodeURIComponent(name)}`;
    let r;
    try { r = await get(link); } catch (e) { return unknown(`The domain registry could not be read: ${e.message}.`); }
    if (r.status === 404 || r.status === 400) continue;
    if (r.status !== 200) return unknown(`The domain registry refused (${r.status}).`);
    let at;
    try { at = Date.parse(JSON.parse(r.body).events.find((e) => e.eventAction === "registration").eventDate) / 1000; } catch { at = NaN; }
    if (!Number.isFinite(at) || at > now) return unknown(`The registry gives no registration date for ${name}.`, link);
    const said = `${name} was registered on ${day(at)}, ${daysAgo(at, now)} days ago.`;
    if (i > 0) return unknown(`${said} The website is only a part of it (${host}), which may be newer or somebody else's.`, link);
    return add("domain-age", now - at >= YEAR ? "ok" : "problem", said, link);
  }
  unknown(`The registry does not know ${host}.`);
}

// ---------------------------------------------------------------- Telegram

/** The posts of one t.me/s/ page. */
export function telegramPosts(html, name) {
  const out = [];
  const parts = html.split(/data-post="/).slice(1);
  for (const p of parts) {
    const id = /^(\w{1,40})\/(\d{1,10})"/.exec(p);
    if (!id || id[1].toLowerCase() !== name.toLowerCase()) continue;
    // The last <time> is the post's own; an earlier one can belong to a video.
    const at = Math.floor(Date.parse([...p.matchAll(/<time[^>]{0,200}\sdatetime="([^"]{10,40})"/g)].at(-1)?.[1] ?? "") / 1000);
    if (!Number.isFinite(at)) continue;
    const body = p.search(/class="[^"]{0,200}js-message_text/);
    const foot = p.search(/class="[^"]{0,200}tgme_widget_message_footer/);
    out.push({
      id: Number(id[2]), at,
      text: body < 0 ? "" : htmlToText(`<p ${p.slice(body, foot > body ? foot : undefined)}`),
      edited: /class="[^"]{0,200}tgme_widget_message_meta[^>]{0,200}>\s{0,20}edited/i.test(p),
    });
  }
  return out.sort((a, b) => a.id - b.id);
}

async function telegram(name, get, add, now) {
  const page = `https://t.me/s/${name}`;
  const both = (verdict, why) => { add("telegram-history", verdict, why, page); add("telegram-prices", "unknown", "No posts could be read.", page); };
  const read = async (before) => {
    const r = await get(before ? `${page}?before=${before}` : page, { hosts: ["t.me"] });
    return { ...r, posts: r.status === 200 && new URL(r.url).pathname.startsWith("/s/") ? telegramPosts(r.body, name) : [] };
  };
  let first;
  try { first = await read(); } catch (e) { both("unknown", `Telegram could not be read: ${e.message}.`); return []; }
  if (!first.posts.length) { both("unknown", `Telegram shows no public posts for @${name}: it may be private, a group, a person, empty, or not exist.`); return []; }

  const newest = first.posts.at(-1);
  const posts = new Map(first.posts.map((p) => [p.id, p]));
  // Post numbers only grow, so a small number asks for the oldest posts; three more in between.
  let missed = 0;
  for (const before of new Set([25, ...[0.25, 0.5, 0.75].map((f) => Math.ceil(newest.id * f))])) {
    if (before <= 1 || before >= first.posts[0].id) continue;
    try { for (const p of (await read(before)).posts) posts.set(p.id, p); } catch { missed++; }
  }
  const all = [...posts.values()].filter((p) => p.at <= now).sort((a, b) => a.at - b.at);
  const oldest = all[0];
  const pages = [{ source: "telegram", url: page, name: "the Telegram channel", html: first.body, text: htmlToText(first.body) }];
  if (!oldest) { both("unknown", "The posts have no usable dates."); return pages; }
  const latest = all.at(-1);
  const months = new Set(all.map((p) => day(p.at).slice(0, 7)));
  const said = `@${name}: the oldest post found is of ${day(oldest.at)}, the latest of ${day(latest.at)}; posts seen in ${months.size} different months (${all.length} posts read, not all).`;
  const old = now - oldest.at >= YEAR;
  const fresh = now - latest.at <= FRESH;
  // Young for certain only if its very first posts are there; otherwise older ones may be deleted.
  const young = !old && !missed && oldest.id <= 5;
  if (old && fresh) add("telegram-history", "ok", said, `https://t.me/s/${name}/${oldest.id}`);
  else if (!fresh) add("telegram-history", "problem", `${said} Nothing for ${daysAgo(latest.at, now)} days.`, page);
  else if (young) add("telegram-history", "problem", `${said} The channel's first posts are less than a year old.`, `https://t.me/s/${name}/${oldest.id}`);
  else add("telegram-history", "unknown", `${said} Older posts may have been deleted or not been reached.`, page);

  // An edited post may have got its price later: it proves nothing about its date.
  const priced = all.filter((p) => !p.edited && findPrices(p.text, 1).length);
  const then = priced.find((p) => now - p.at >= YEAR);
  const today = priced.findLast((p) => now - p.at <= FRESH);
  const example = (p) => `${day(p.at)}: ${quoted(findPrices(p.text, 1)[0])}`;
  const shown = [then, today].filter(Boolean).map(example).join("; ");
  add("telegram-prices", then && today ? "ok" : "unknown",
    then && today ? `Prices over a year ago and now. ${shown}.`
      : `Prices ${then ? "only in posts over a year old" : today ? "in recent posts, but none found in posts over a year old" : priced.length ? `only in between, first on ${day(priced[0].at)}` : "not found in the posts read; they may be pictures"}.${shown ? ` ${shown}.` : ""}`,
    `https://t.me/s/${name}${then ? `/${then.id}` : today ? `/${today.id}` : ""}`);
  return pages;
}

// ---------------------------------------------------------------- Instagram

async function instagram(name, get, add) {
  const url = `https://www.instagram.com/${name}/`;
  const unknown = (why) => { add("instagram-public", "unknown", `${why} Open it by hand.`, url); return []; };
  let r;
  try { r = await get(url, { hosts: ["www.instagram.com", "instagram.com"] }); } catch (e) { return unknown(`Instagram could not be read: ${e.message}.`); }
  if (/^\/(accounts|challenge)\//.test(new URL(r.url).pathname)) return unknown("Instagram wants a sign-in to show this page.");
  if (r.status !== 200) return unknown(`Instagram refused (${r.status}).`);
  const meta = (name) => htmlToText(/\scontent\s*=\s*"([^"]{1,600})"/i.exec([...r.body.matchAll(/<meta\s[^>]{1,1500}>/gi)].map((m) => m[0]).find((m) => name.test(m)) ?? "")?.[1] ?? "");
  const said = meta(/property\s*=\s*["']og:description["']/i);
  // Only the profile's own summary counts; the page for a missing profile also answers 200.
  if (!/\d[\d.,]*[km]?\s+followers/i.test(said)) return unknown("Instagram shows nothing about this profile without a sign-in.");
  add("instagram-public", "ok", `The profile exists: ${quoted(said)}. This says nothing about its age.`, url);
  const text = `${said} ${meta(/\sname\s*=\s*["']description["']/i)}`; // the second one can hold what the owner wrote about themselves
  return [{ source: "instagram", url, name: "the Instagram profile", html: text, text }];
}

// ---------------------------------------------------------------- phone, address, account

/**
 * Some pages repeat words of their own address ("nothing found for …"). A page
 * whose address already holds what we look for proves nothing by showing it, and
 * neither does one whose address cannot be read to the end.
 */
function repeats(page, wanted) {
  return [page.url, page.asked ?? page.url].some((raw) => {
    let url;
    try { url = decodeURIComponent(raw); } catch { return true; }
    return /%[0-9a-f]{2}/i.test(url) || wanted(normalise(url));
  });
}

/** The first page of each source, with what was found there. */
const perSource = (pages, find) => {
  const out = new Map();
  for (const p of pages) {
    const hit = out.has(p.source) ? null : find(p);
    if (hit) out.set(p.source, { p, hit });
  }
  return [...out.values()];
};
const also = (rest) => (rest.length ? ` Also on ${rest.map(({ p }) => p.name).join(" and ")}.` : "");

function phone(given, all, add) {
  const tail = normalise(given).replace(/\D/g, "").slice(-7);
  const pages = all.filter((p) => !repeats(p, (u) => u.replace(/\D/g, "").includes(tail)));
  const hits = perSource(pages, (p) => findPhone(`${p.text} ${phoneLinks(links(p.html)).join(" | ")}`, given));
  if (hits.length) {
    const [{ p, hit }, ...rest] = hits;
    return add("phone", "ok", `The phone number given is shown on ${p.name}, as ${quoted(hit)}.${also(rest)} Nobody called it.`, p.url, hits.map((h) => h.p.source));
  }
  if (!pages.length) return add("phone", "unknown", "There was no page to compare the phone number with.");
  const other = pages.map((p) => [p, phoneLinks(links(p.html))]).find(([, l]) => l.length);
  if (other) return add("phone", "problem", `The phone number given is not on the pages read. ${other[0].name[0].toUpperCase()}${other[0].name.slice(1)} offers other numbers: ${quote(other[1])}.`, other[0].url);
  add("phone", "unknown", `The phone number given was not found on the pages read.`, pages[0].url);
}

function address(given, all, add) {
  const want = new Set(words(given));
  const pages = all.filter((p) => !repeats(p, (u) => words(u).filter((w) => want.has(w)).length >= 2));
  const looked = pages.map((p) => ({ p, ...findAddress(p.text, given) })).sort((a, b) => b.found - a.found);
  const best = looked[0];
  if (!best) return add("address", "unknown", "There was no page to compare the address with.");
  if (best.of < 3) return add("address", "unknown", "The address given is too short to compare. It needs the street and the number.", best.p.url);
  if (best.found === best.of) {
    const full = perSource(looked.filter((l) => l.found === l.of).map((l) => l.p), () => true);
    return add("address", "ok", `The address given is shown on ${best.p.name}: ${quoted(best.excerpt)}.${also(full.slice(1))} Nobody visited it.`, best.p.url, full.map((h) => h.p.source));
  }
  add("address", "unknown", best.found ? `Only part of the address given (${best.found} of ${best.of} words) was found on ${best.p.name}: ${quoted(best.excerpt)}.` : "The address given was not found on the pages read.", best.p.url);
}

/**
 * Without this, all the rest may describe somebody else's business: anyone can
 * give a well-known exchanger's website. `mark` is the short name the app asks
 * the sarraf to write there (the server makes sure nobody else has the same);
 * its whole account address counts too. It speaks only for the site or channel
 * it is written on, so the text says what else was found on that one.
 */
function account(subject, mark, pages, add, proved) {
  const names = [mark, subject].map((s) => s?.toLowerCase()).filter((s) => /^(s-[0-9a-f]{12}|0x[0-9a-f]{40})$/.test(s ?? ""));
  const inside = (text) => names.some((s) => new RegExp(`(?<![a-z0-9-])${s}(?![a-z0-9-])`, "i").test(text));
  const hits = perSource(pages, (p) => inside(p.html) && !repeats(p, inside));
  if (!hits.length) return add("account-shown", "unknown", `Nothing found connects this Dovizir account with these pages: they could belong to somebody else. The app asks the sarraf to write ${names[0] ?? "the account's address"} there until the check is over.`);
  // Where most is proven comes first.
  const score = ({ p }) => NEEDED.filter(([, has]) => has(proved[p.source])).length;
  hits.sort((a, b) => score(b) - score(a));
  const [{ p }, ...rest] = hits;
  const list = (yes) => NEEDED.filter(([, has]) => has(proved[p.source]) === yes).map(([name]) => name).join(", ");
  add("account-shown", "ok",
    `This sarraf's Dovizir name or account is written on ${p.name}.${also(rest)} ${OWNER_ONLY.has(p.source) ? "Open it and check that the owner wrote it" : "It could be a visitor's comment: open the page and check that the owner wrote it"}. Found in the same place: ${list(true) || "nothing else"}.${list(false) ? ` Not found there: ${list(false)}.` : ""}`,
    p.url, hits.map((h) => h.p.source));
}

// ---------------------------------------------------------------- what was proven where

/** What one site or channel has to show besides the account. Its `proved` holds the checks that were ok there. */
const NEEDED = [
  ["a year of prices", (on) => on.has("price-history") || (on.has("telegram-history") && on.has("telegram-prices"))],
  ["the phone number", (on) => on.has("phone")],
  ["the address", (on) => on.has("address")],
];
/** Where nobody but the owner can write: t.me/s/ shows a channel's posts without the comments. Any part of a website's page can be a visitor's. */
const OWNER_ONLY = new Set(["telegram"]);

// ---------------------------------------------------------------- all together

/**
 * What is found is kept with the decision, even after the sarraf deletes the
 * details. It quotes the public pages, so it holds a phone number or address
 * that they show; what was given and is not on them is not repeated.
 * @param get from createFetcher(); one request at a time.
 * @param summarise the unused hook of the README: (evidence) => Promise<string>.
 */
export async function gather({ subject, details, mark = null, get, now = () => Math.floor(Date.now() / 1000), summarise = null }) {
  const d = readDetails(details);
  const evidence = [];
  const proved = { website: new Set(), telegram: new Set(), instagram: new Set() };
  /** `sources`: where an "ok" was seen. */
  const add = (check, verdict, found, url, sources = []) => {
    if (verdict === "ok") for (const s of sources) proved[s].add(check);
    let safe;
    try { safe = url && checkUrl(url).href; } catch { /* no link then */ }
    evidence.push({ check, verdict, found: clean(found), ...(safe && safe.length <= 2000 ? { url: safe } : {}), checkedAt: now() });
  };
  if (d.bad.length) add("details-given", "unknown", `These cannot be used as given: ${d.bad.join(", ")}.`);
  if (!d.website && !d.telegram && !d.instagram) {
    if (!d.bad.length) add("details-given", "unknown", "No website, Telegram channel or Instagram page was given, so nothing could be looked up.");
    return { evidence, recommendation: "look" };
  }
  const pages = [];
  const t = now();
  const inTime = async (...a) => {
    if (now() - t >= MAX_SECONDS) throw new FetchError("timeout", "the time for this sarraf was used up");
    return get(...a);
  };
  const on = (source) => (check, verdict, found, url) => add(check, verdict, found, url, [source]);
  if (d.website) {
    pages.push(...(await website(d.website, inTime, on("website"))));
    await archive(d.website, inTime, on("website"), t);
    await domainAge(d.website, inTime, on("website"), t);
  }
  if (d.telegram) pages.push(...(await telegram(d.telegram, inTime, on("telegram"), t)));
  if (d.instagram) pages.push(...(await instagram(d.instagram, inTime, on("instagram"))));
  if (d.phone) phone(d.phone, pages, add); else add("phone", "unknown", "No phone number was given.");
  if (d.address) address(d.address, pages, add); else add("address", "unknown", "No address was given.");
  account(subject, mark, pages, add, proved);

  const recommendation = recommend(evidence, proved);
  if (summarise) add("summary", "unknown", await summarise(evidence));
  return { evidence, recommendation };
}

/**
 * "approve" only when nothing speaks against it and ONE place, where only its
 * owner can write, shows the account, a year of prices, the phone and the
 * address. Never "reject": a program that cannot open a page must not turn a
 * business away.
 * @param proved source → the checks that were ok there.
 */
export function recommend(evidence, proved) {
  if (evidence.some((e) => e.verdict === "problem")) return "look";
  const whole = ([source, on]) => OWNER_ONLY.has(source) && on.has("account-shown") && NEEDED.every(([, has]) => has(on));
  return Object.entries(proved).some(whole) ? "approve" : "look";
}
