// Offline tests for the Shopify feeds, live stock checks and Telegram delivery.
import assert from "node:assert";
import { processAdded, processRestocked, isNotifiableVariant, runChecks } from "../src/monitor.js";

// --- mock state -----------------------------------------------------------
let CATALOG = {}; // collection -> [products]
let LIVE = {}; // handle -> [available variant id strings]
let PAGES = [];
let WAITS = [];
let PAGE_ERRORS = {};
let STOCK = {}; // variant ID -> direct lookup response
let LOOKUPS = [];
let SENT = []; // captured Telegram payloads
let FAIL_BATCH = 0;
let FAIL_SEND = false; // when true, the Telegram POST responds non-2xx

function findByHandle(handle) {
  for (const products of Object.values(CATALOG)) {
    const p = products?.find((x) => x.handle === handle);
    if (p) return p;
  }
  return null;
}

function resp(obj, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => obj, text: async () => (typeof obj === "string" ? obj : JSON.stringify(obj)) };
}

global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.includes("products.json")) {
    const { pathname, searchParams } = new URL(url);
    const coll = pathname === "/products.json" ? "all" : pathname.split("/")[2];
    const page = Number(searchParams.get("page"));
    const limit = Number(searchParams.get("limit"));
    const key = `${coll}/${page}`;
    PAGES.push(key);
    const status = PAGE_ERRORS[key]?.shift();
    if (status) return { ok: false, status, headers: new Headers(status === 429 ? { "Retry-After": "4" } : {}) };
    if (CATALOG[coll] == null) return { ok: false, status: 404 };
    return resp({ products: CATALOG[coll].slice((page - 1) * limit, page * limit) });
  }
  if (url.includes("/variants/")) {
    const id = url.split("/variants/")[1].replace(/\.js$/, "");
    LOOKUPS.push(id);
    return id in STOCK ? resp(STOCK[id]) : resp("unknown variant", false);
  }
  if (url.includes("/products/") && url.endsWith(".js")) {
    const handle = url.split("/products/")[1].replace(/\.js$/, "");
    if (LIVE[handle] === null) return { ok: false, status: 404 };
    const liveIds = LIVE[handle] || [];
    const prod = findByHandle(handle);
    const variants = (prod?.variants || []).map((v) => ({ id: v.id, available: liveIds.includes(String(v.id)) }));
    return resp({ variants });
  }
  if (opts.method === "POST") {
    SENT.push(JSON.parse(opts.body));
    const fail = FAIL_SEND || SENT.length === FAIL_BATCH;
    return resp(fail ? "rate limited" : "ok", !fail);
  }
  return resp("unhandled", false);
};

function makeEnv() {
  const store = new Map();
  return {
    STORE_BASE_URL: "https://example.test",
    sleep: async (ms) => { WAITS.push(ms); },
    TG_BOT_TOKEN: "x",
    TG_CHAT_ID: "1",
    STATE: {
      get: async (k, type) => (store.has(k) ? (type === "json" ? JSON.parse(store.get(k)) : store.get(k)) : null),
      put: async (k, v) => void store.set(k, v),
    },
    _store: store,
  };
}

const V = (id, name, available, price = "1000.00") => ({ id, option1: name, title: name, available, price });
let passed = 0;
function check(desc, cond) {
  assert.ok(cond, "FAILED: " + desc);
  console.log("  ok -", desc);
  passed++;
}

// --- unit: variant filter --------------------------------------------------
check("decant excluded", !isNotifiableVariant(V("x", "10 ML DECANT", true)));
check("typo DECAANT excluded", !isNotifiableVariant(V("x", "20 ML DECAANT", true)));
check("sample excluded", !isNotifiableVariant(V("x", "1.2 ML SAMPLE", true)));
check("miniature excluded", !isNotifiableVariant(V("x", "7 ML MINIATURE", true)));
check("tester included", isNotifiableVariant(V("x", "100 ML TESTER", true)));
check("retail included", isNotifiableVariant(V("x", "50 ML RETAIL", true)));

// --- restocked-gems scenarios ---------------------------------------------
async function restockedTests() {
  const env = makeEnv();
  const NAME = "restocked-gems";
  const P1 = { id: 1, title: "Musc", handle: "musc", variants: [V("d1", "10 ML DECANT", true), V("r1", "50 ML RETAIL", false), V("t1", "100 ML TESTER", false)] };
  const P2 = { id: 2, title: "Other", handle: "other", variants: [V("o1", "30 ML TESTER", true), V("o2", "100 ML RETAIL", false)] };
  CATALOG[NAME] = [P1, P2];
  const setv = (p, id, a) => { p.variants.find((v) => v.id === id).available = a; };
  const run = async () => { SENT = []; return processRestocked(env, NAME, "Restocked Gems", CATALOG[NAME]); };

  await run(); // seed
  check("seed: only o1 tracked (decant d1 excluded, r1/t1 sold out)", JSON.stringify(JSON.parse(env._store.get(NAME)).sort()) === JSON.stringify(["o1"]));
  check("seed: one monitoring-started notification", SENT.length === 1 && SENT[0].text.includes("Monitoring started"));

  setv(P1, "d1", false); setv(P1, "d1", true); LIVE.musc = ["d1"]; // decant toggles
  await run();
  check("decant flip -> no alerts", SENT.length === 0);

  setv(P1, "r1", true); LIVE.musc = ["d1", "r1"]; // retail back, .js confirms
  await run();
  check("retail restock confirmed -> 1 alert naming 50 ML RETAIL", SENT.length === 1 && SENT[0].text.includes("50 ML RETAIL"));

  setv(P2, "o2", true); LIVE.other = ["o1"]; // feed says o2 avail, .js does NOT confirm
  await run();
  check("unconfirmed candidate -> no alert", SENT.length === 0);
  check("unconfirmed candidate -> not saved to state", !JSON.parse(env._store.get(NAME)).includes("o2"));

  LIVE.other = ["o1", "o2"]; // now .js confirms
  await run();
  check("retry confirms o2 -> 1 alert", SENT.length === 1 && SENT[0].text.includes("100 ML RETAIL"));

  setv(P1, "t1", true);
  P1.variants.push(V("t2", "30 ML TESTER", true));
  LIVE.musc = ["d1", "r1", "t1", "t2"];
  await run();
  check("two variants same product -> 1 grouped alert", SENT.length === 1 && SENT[0].text.includes("100 ML TESTER") && SENT[0].text.includes("30 ML TESTER"));

  STOCK.o1 = { id: "o1", available: false };
  setv(P2, "o1", false); LIVE.other = ["o2"]; // tester sells out
  await run();
  check("sell-out -> no alert", SENT.length === 0);
  check("sell-out -> o1 dropped from state", !JSON.parse(env._store.get(NAME)).includes("o1"));

  // Pagination-flicker fix: a seen in-stock variant whose product drops out of
  // the feed must NOT be treated as sold-out, else it re-alerts on return.
  STOCK.o2 = { id: "o2", available: true };
  CATALOG[NAME] = [P1]; // P2 (with in-stock o2) momentarily missing from feed
  await run();
  check("restock: variant missing from feed -> not dropped", JSON.parse(env._store.get(NAME)).includes("o2"));
  check("restock: missing-from-feed -> no alert", SENT.length === 0);
  CATALOG[NAME] = [P1, P2]; LIVE.other = ["o2"]; // P2 returns, o2 still in stock
  await run();
  check("restock: reappearing in-stock variant -> no duplicate alert", SENT.length === 0);
}

// --- new-arrivals scenarios ------------------------------------------------
async function addedTests() {
  const env = makeEnv();
  const NAME = "new-arrivals";
  LIVE = { x: ["a1"], y: ["a2"], z: ["a3"] };
  CATALOG[NAME] = [{ id: 50, title: "Arrival1", handle: "x", variants: [V("a1", "100 ML RETAIL", true)] }];
  const run = async () => { SENT = []; return processAdded(env, NAME, "New Arrivals", CATALOG[NAME]); };

  await run(); // seed
  check("added seed: one monitoring-started notification", SENT.length === 1);
  await run(); // no change
  check("added: no change -> no alert + no write detail", SENT.length === 0);
  CATALOG[NAME].unshift({ id: 99, title: "Arrival2", handle: "y", variants: [V("a2", "50 ML RETAIL", true)] });
  await run();
  check("added: new listing -> 1 alert", SENT.length === 1 && SENT[0].text.includes("Arrival2"));

  // Silent-drop fix: a failed send must NOT mark the product seen.
  FAIL_SEND = true;
  CATALOG[NAME].unshift({ id: 123, title: "Arrival3", handle: "z", variants: [V("a3", "50 ML RETAIL", true)] });
  await run();
  check("added: send fails -> attempted but not saved", SENT.length === 1 && !JSON.parse(env._store.get(NAME)).includes("123"));
  FAIL_SEND = false;
  await run();
  check("added: next run retries the dropped product -> delivered + saved", SENT.length === 1 && SENT[0].text.includes("Arrival3") && JSON.parse(env._store.get(NAME)).includes("123"));

  // Pagination-flicker fix: a seen product that drops out of the feed must stay
  // seen and must NOT re-notify when it reappears.
  const full = CATALOG[NAME];
  CATALOG[NAME] = full.filter((p) => p.id !== 99); // 99 momentarily missing
  await run();
  check("added: seen product missing from feed -> no alert, stays seen", SENT.length === 0 && JSON.parse(env._store.get(NAME)).includes("99"));
  CATALOG[NAME] = full; // 99 reappears in the feed
  await run();
  check("added: reappearing product -> no duplicate alert", SENT.length === 0);
}

async function combinedTests() {
  const env = makeEnv();
  const watch = "restocked-gems";
  const arrivals = "new-arrivals";
  const tester = V(101, "120 ML TESTER (Batch 2011)", true);
  const vintage = { id: 10, title: "Vintage", handle: "vintage", variants: [
    tester, V(102, "10 ML DECANT", true), V(103, "120 ML TESTER (Batch 2014)", false),
  ] };
  const other = { id: 20, title: "Other", handle: "other", variants: [V(201, "100 ML TESTER", true)] };
  CATALOG = { all: [vintage, other], [arrivals]: [vintage, other], [watch]: [vintage] };
  LIVE = { vintage: ["101", "102"], other: ["201"] };
  const tracked = (id) => JSON.parse(env._store.get(watch)).includes(String(id));
  const run = async () => {
    SENT = [];
    LOOKUPS = [];
    await runChecks(env);
  };

  await run();
  CATALOG.all = null; // Exercise both fallback collections for the remaining checks.
  check("the full catalog seeds both trackers once", tracked(101) && tracked(201) && !tracked(102) && SENT.length === 2);
  CATALOG[watch] = [];
  await run();
  check("leaving the rotating collection changes nothing", !SENT.length && !LOOKUPS.length && tracked(101));

  tester.available = false;
  STOCK[101] = { id: 101, available: true };
  await run();
  check("a stale sold-out flag cannot trigger a duplicate", tracked(101));
  STOCK[101].available = false;
  LIVE.vintage = ["102"];
  await run();
  check("tester sells out outside Restocked Gems while a decant remains", !tracked(101) && !SENT.length);
  tester.available = true;
  await run();
  check("the decant alone cannot confirm the tester", !tracked(101) && !SENT.length);
  LIVE.vintage.push("101");
  FAIL_SEND = true;
  await run();
  check("failed restock notification stays pending", !tracked(101) && SENT.length === 1);
  FAIL_SEND = false;
  await run();
  check("restock outside Restocked Gems retries with the right batch",
    SENT.length === 1 && SENT[0].text.includes("2011") && !SENT[0].text.includes("2014") && tracked(101));
  CATALOG[watch] = [vintage];
  await run();
  check("later appearance in Restocked Gems does not alert twice", !SENT.length);

  CATALOG[arrivals] = [vintage];
  await run();
  check("a failed lookup for a missing product preserves its state", tracked(201) && LOOKUPS.includes("201"));
  STOCK[201] = { id: 999, available: false };
  await run();
  check("a mismatched lookup preserves state", tracked(201));
  STOCK[201] = { id: 201, available: false };
  await run();
  check("a confirmed sell-out after disappearing from both feeds clears state", !tracked(201));
  CATALOG[arrivals].push(other);
  CATALOG[watch].push(other);
  await run();
  check("the same restock in both feeds alerts once", SENT.length === 1 && SENT[0].text.includes("Other") && tracked(201));

  const listing = { id: 30, title: "New", handle: "new", variants: [V(301, "50 ML RETAIL", true)] };
  CATALOG[arrivals].push(listing, listing);
  CATALOG[watch].push(listing);
  LIVE.new = ["301"];
  FAIL_SEND = true;
  await run();
  check("a listing has only one notification path even when sending fails", SENT.length === 1 && SENT[0].text.includes("New Arrivals") && !tracked(301));
  FAIL_SEND = false;
  await run();
  check("the listing retries without a second restock alert", SENT.length === 1 && tracked(301));
  await run();
  check("a new listing stays quiet after delivery", !SENT.length);
  CATALOG[arrivals] = null;
  CATALOG[watch] = [vintage];
  await run();
  check("a failed feed never triggers a scan of all missing IDs", tracked(201) && tracked(301) && !LOOKUPS.length);
  CATALOG[arrivals] = [vintage, other, listing];
  CATALOG[watch] = null;
  other.variants.push(V(202, "50 ML RETAIL", true));
  LIVE.other.push("202");
  await run();
  check("a new bottle on an old listing alerts even during a Restocked Gems outage",
    SENT.length === 1 && SENT[0].text.includes("50 ML RETAIL") && tracked(202));
}

async function batchTests() {
  const env = makeEnv();
  const name = "restocked-gems";
  const products = Array.from({ length: 40 }, (_, i) => ({
    id: i, handle: `product-${i}`, title: `Bottle #${i} & friends`,
    variants: [V(1000 + i, `100 ML TESTER (Batch ${i})`, false)],
  }));
  CATALOG = { [name]: products };
  SENT = [];
  const run = () => processRestocked(env, name, "Restocks", products);
  await run();
  check("an all-sold-out catalog can seed", env._store.get(name) === "[]");
  for (const p of products) {
    p.variants[0].available = true;
    LIVE[p.handle] = [String(p.variants[0].id)];
  }
  SENT = [];
  FAIL_BATCH = 2;
  await run();
  check("large restocks split into messages", SENT.length >= 2 && SENT.every((m) => m.text.length <= 4000));
  const messages = SENT.map((m) => m.text).join("\n");
  check("each bottle and variant appears in the batch", products.every((p) =>
    messages.includes(`Bottle #${p.id} &amp; friends`) && messages.includes(p.variants[0].title)));
  const failed = products.filter((p) => SENT[1].text.includes(p.variants[0].title));
  const saved = new Set(JSON.parse(env._store.get(name)));
  check("only successful batches count as sent", products.every((p) =>
    saved.has(String(p.variants[0].id)) === !failed.includes(p)));
  FAIL_BATCH = 0;
  SENT = [];
  await run();
  const retried = SENT.map((m) => m.text).join("\n");
  check("the next run retries only the failed batch", products.every((p) =>
    retried.includes(p.variants[0].title) === failed.includes(p)));
}

async function catalogTests() {
  const env = makeEnv();
  const name = "restocked-gems";
  const saved = (key, id) => JSON.parse(env._store.get(key)).includes(String(id));
  const run = async () => {
    SENT = [];
    PAGES = [];
    WAITS = [];
    LOOKUPS = [];
    return runChecks(env);
  };
  const firstPage = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1, handle: `bottle-${i}`, title: `Bottle ${i}`,
    variants: [V(5000 + i, "100 ML RETAIL", false)],
  }));
  const tester = V(3011, "120 ML TESTER (Batch 2011)", false);
  const vintage = { id: 501, handle: "vintage", title: "Vintage", variants: [tester, V(3014, "5 ML DECANT", true)] };
  const jungle = { id: 502, handle: "jungle", title: "Jungle", variants: [V(3020, "100 ML TESTER", true)] };
  const all = [...firstPage, vintage, jungle];
  LIVE = { vintage: ["3014"], jungle: ["3020"] };
  CATALOG = { all, "new-arrivals": [jungle], [name]: [] };
  PAGE_ERRORS = { "all/2": [429, 503] };
  await run();
  check("a rate limit and a server error retry the same page without switching feeds",
    PAGES.join() === "all/1,all/2,all/2,all/2" && WAITS.join() === "500,4000,2000");
  check("the baseline includes sold-out listings but only available eligible variants",
    SENT.length === 2 && saved("new-arrivals", 501) && saved(name, 3020) && !saved(name, 3011) && !saved(name, 3014));

  tester.available = true;
  LIVE.vintage.push("3011");
  await run();
  check("a vintage bottle outside both collections triggers one alert from a later catalog page",
    PAGES.join() === "all/1,all/2" && SENT.length === 1 && SENT[0].text.includes("Batch 2011") && saved(name, 3011));
  jungle.variants[0].available = false;
  STOCK[3020] = { id: 3020, available: false };
  await run();
  check("an existing product can sell out while still in the catalog", !SENT.length && !saved(name, 3020));
  jungle.variants[0].available = true;
  await run();
  check("an existing product can alert again", SENT.length === 1 && SENT[0].text.includes("Jungle") && saved(name, 3020));
  await run();
  check("an unchanged full catalog stays quiet", !SENT.length && !LOOKUPS.length);

  const hidden = { id: 503, handle: "hidden", title: "Hidden", variants: [V(3333, "50 ML TESTER", true)] };
  all.push(hidden);
  LIVE.hidden = null;
  await run();
  check("an inaccessible listing cannot trigger a new or restock alert",
    !SENT.length && !saved("new-arrivals", 503) && !saved(name, 3333));
  LIVE.hidden = ["3333"];
  await run();
  check("a publicly available listing alerts once when it becomes accessible",
    SENT.length === 1 && SENT[0].text.includes("New Arrivals") && saved("new-arrivals", 503) && saved(name, 3333));

  const partial = { id: 504, handle: "partial", title: "Partial", variants: [V(4040, "40 ML PARTIAL", true)] };
  all.unshift(partial);
  LIVE.partial = ["4040"];
  CATALOG["new-arrivals"] = [jungle, vintage, hidden];
  CATALOG[name] = [vintage];
  PAGE_ERRORS = { "all/2": [500, 500, 500] };
  await run();
  check("a failed later page discards the partial catalog and reads both fallback feeds",
    PAGES.join() === "all/1,all/2,all/2,all/2,new-arrivals/1,restocked-gems/1" && !SENT.length && !saved("new-arrivals", 504));
  await run();
  check("a recovered catalog delivers a previously unseen listing", SENT.length === 1 && saved(name, 4040));

  CATALOG.all = [];
  CATALOG[name].push(partial);
  jungle.variants.push(V(3030, "75 ML TESTER", true));
  LIVE.jungle.push("3030");
  await run();
  check("an empty catalog falls back and still catches a new variant", SENT.length === 1 && saved(name, 3030));
  CATALOG.all = all;
  await run();
  check("returning to the catalog after a fallback alert stays quiet", !SENT.length);

  CATALOG.all = [{ ...jungle, variants: [{ id: 3020 }] }];
  await run();
  check("a malformed stock flag cannot wipe state", PAGES.includes("new-arrivals/1") && !SENT.length && saved(name, 3020));
  CATALOG.all = null;
  const empty = makeEnv();
  await assert.rejects(() => runChecks(empty), /full catalog scan/);
  check("fallback data cannot seed a partial baseline", !empty._store.size && !SENT.length);
  CATALOG = {};
  const previous = new Map(env._store);
  await assert.rejects(run, /No usable catalog/);
  assert.deepEqual(env._store, previous);
  check("a total outage fails the run without changing either tracker", !SENT.length);
}

async function guardTests() {
  const env = makeEnv();
  const products = Array.from({ length: 251 }, (_, i) => ({
    id: i + 1, handle: `guard-${i}`, title: `Bottle ${i}`,
    variants: [V(8000 + i, "50 ML RETAIL", true)],
  }));
  CATALOG = { all: products, "new-arrivals": products, "restocked-gems": [] };
  await runChecks(env);
  const previous = new Map(env._store);
  SENT = [];
  LOOKUPS = [];
  CATALOG.all = products.slice(0, 10);
  check("a short response missing most tracked IDs uses the fallback",
    (await runChecks(env)).includes("[fallback]") && !LOOKUPS.length);
  const page = products.slice(0, 250);
  CATALOG.all = [...page, ...page];
  check("a repeated full page cannot masquerade as a complete catalog",
    (await runChecks(env)).includes("[fallback]"));
  assert.deepEqual(env._store, previous);
  check("recovering from a partial catalog preserves both trackers", !SENT.length);

  CATALOG.all = products;
  const bottle = products[0];
  const hidden = V(9001, "100 ML TESTER", true);
  bottle.variants.push(hidden);
  LIVE[bottle.handle] = null;
  await runChecks(env);
  check("hidden variants on existing products never count as delivered",
    !SENT.length && !JSON.parse(env._store.get("restocked-gems")).includes("9001"));
  LIVE[bottle.handle] = ["8000", "9001"];
  await runChecks(env);
  check("a hidden variant can alert when its product page becomes accessible",
    SENT.length === 1 && SENT[0].text.includes("100 ML TESTER"));
}

await restockedTests();
await addedTests();
await combinedTests();
await batchTests();
await catalogTests();
await guardTests();
console.log(`\nAll ${passed} checks passed.`);
