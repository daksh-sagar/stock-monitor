// The store rotates products out of Restocked Gems, sometimes while a bottle
// is still available. Check variants across both feeds. New Arrivals also
// drives a separate, permanent record of product IDs for listing alerts.

// Collection handles only; the store base URL comes from env (a secret), so the
// target site isn't hard-coded in this repo. Both read in full (maxPages null).
const COLLECTIONS = [
  { name: "new-arrivals", maxPages: null, mode: "added" }, // ~5k items; can land deep
  { name: "restocked-gems", maxPages: null, mode: "restocked" },
];

// Variant types we IGNORE for restock alerts (small try-size formats). Matched
// case-insensitively as a substring of the variant name. "DECAANT" covers a
// real typo present in the store's data.
const EXCLUDE_VARIANT_TYPES = [
  "DECANT", "DECAANT", "SAMPLE", "MINIATURE", "ROLL ON", "ROLL-ON", "ROLLON",
];

const PAGE_SIZE = 250;
const HARD_PAGE_CAP = 60; // safety stop for full fetches (~15k items)
const MAX_SELL_OUT_CHECKS = 16; // bound requests if a collection returns a partial page
const MAX_INDIVIDUAL = 8; // combine larger drops into batches
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// Store URLs are derived from env.STORE_BASE_URL (a secret) at runtime.
const storeBase = (env) => (env.STORE_BASE_URL || "").replace(/\/+$/, "");
const productUrl = (base, h) => `${base}/products/${h}`;

// ---------------------------------------------------------------------------
// Helpers

function titleCase(name) {
  return name.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

function variantName(v) {
  return v.option1 || v.title || "?";
}

function isNotifiableVariant(v) {
  const name = variantName(v).toUpperCase();
  return !EXCLUDE_VARIANT_TYPES.some((t) => name.includes(t));
}

function productPrice(p) {
  const v = (p.variants || [])[0];
  return v && v.price ? v.price : null;
}

// Escape the small set of characters Telegram's HTML parse mode treats specially.
function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

async function fetchProducts(url, maxPages) {
  const limit = maxPages == null ? HARD_PAGE_CAP : maxPages;
  const products = [];
  let page = 1;
  for (; page <= limit; page++) {
    const r = await fetch(`${url}?limit=${PAGE_SIZE}&page=${page}`, {
      headers: { "User-Agent": UA },
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url} page ${page}`);
    const { products: batch } = await r.json();
    if (!Array.isArray(batch)) throw new Error(`Missing products on page ${page}`);
    if (batch.length === 0) break;
    products.push(...batch);
    if (batch.length < PAGE_SIZE) break; // last (partial) page reached the end
  }
  // We stopped on the page cap with a still-full last page -> likely truncated.
  if (page > limit && maxPages == null) {
    console.warn(`[fetch] hit HARD_PAGE_CAP=${limit} for ${url}; collection may be truncated — raise the cap.`);
  }
  return products;
}

// Real-time set of in-stock variant-id strings from the storefront .js endpoint
// (same data the live page uses). Returns null if the check itself failed, so
// the caller can retry next run rather than act on a guess.
async function liveAvailableVariants(base, handle) {
  try {
    const r = await fetch(`${productUrl(base, handle)}.js`, { headers: { "User-Agent": UA } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    return new Set((data.variants || []).filter((v) => v.available === true).map((v) => String(v.id)));
  } catch (e) {
    console.error(`live-check failed for ${handle}: ${e}`);
    return null;
  }
}

// When the last bottle sells, the product can disappear from both feeds.
// Check its exact variant before treating a missing row as a sell-out.
async function soldOut(base, id) {
  try {
    const r = await fetch(`${base}/variants/${id}.js`, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const v = await r.json();
    return String(v.id) === id && v.available === false;
  } catch (e) {
    console.error(`Could not verify stock for variant ${id}: ${e}`);
    return false;
  }
}

async function loadSeen(env, name) {
  const arr = await env.STATE.get(name, "json"); // null if missing (first run)
  return arr === null ? null : new Set(arr);
}

async function saveSeen(env, name, ids) {
  // Sorted so the committed state file shows minimal, readable diffs run-to-run.
  await env.STATE.put(name, JSON.stringify([...ids].sort()));
}

// Send one message via the Telegram Bot API. Returns true only if Telegram
// accepted it (HTTP 2xx) — callers rely on this to decide whether to record the
// item as seen. `preview` shows a rich link card (product photo) for the URL.
async function sendTelegram(env, { text, url, preview = false }) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) {
    console.error("TG_BOT_TOKEN/TG_CHAT_ID not set; cannot notify.");
    return false;
  }
  const api = `https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`;
  const payload = {
    chat_id: env.TG_CHAT_ID,
    text,
    parse_mode: "HTML",
    link_preview_options:
      preview && url ? { url, prefer_large_media: true } : { is_disabled: true },
  };
  try {
    const r = await fetch(api, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!r.ok) console.error(`telegram HTTP ${r.status}: ${await r.text()}`);
    return r.ok;
  } catch (e) {
    console.error(`telegram error: ${e}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Notifications
//
// Include every product in large drops. Only record the IDs in messages
// Telegram accepted, so a failed batch can retry on the next run.
async function sendBatches(env, messages) {
  const sent = new Set();
  let text = "";
  let ids = [];
  async function flush() {
    if (await sendTelegram(env, { text })) {
      for (const id of ids) sent.add(id);
    }
    text = "";
    ids = [];
  }
  for (const message of messages) {
    if (text && text.length + message.text.length + 2 > 4000) await flush();
    text += (text ? "\n\n" : "") + message.text;
    ids.push(message.id);
  }
  if (text) await flush();
  return sent;
}

async function notifyAdded(env, label, products) {
  const base = storeBase(env);
  if (products.length > MAX_INDIVIDUAL) {
    return sendBatches(env, products.map((p) => ({
      id: String(p.id),
      text: `🛍️ <a href="${productUrl(base, p.handle)}">${esc(p.title || "Product")}</a> · ${esc(label)}`,
    })));
  }
  const results = await Promise.all(
    products.map(async (p) => {
      const price = productPrice(p);
      const head = price ? `₹${esc(price)}` : "New product";
      const link = productUrl(base, p.handle || "");
      const ok = await sendTelegram(env, {
        text:
          `🛍️ <b><a href="${link}">${esc(p.title || "Product")}</a></b>\n` +
          `${head} · in ${esc(label)}`,
        url: link,
        preview: true,
      });
      return ok ? String(p.id) : null;
    })
  );
  return new Set(results.filter(Boolean));
}

// `items` is a list of { p, v }. Group by product so a product restocking
// several variants becomes one notification that names the variants.
async function notifyRestocked(env, items) {
  const base = storeBase(env);
  const byProduct = new Map();
  for (const { p, v } of items) {
    if (!byProduct.has(p.id)) byProduct.set(p.id, { p, vs: [] });
    byProduct.get(p.id).vs.push(v);
  }
  const messages = [...byProduct.values()].map(({ p, vs }) => {
    const names = vs.map(variantName).join(", ");
    const prices = vs.map((v) => v.price).filter(Boolean);
    let priceLine = "";
    if (prices.length) {
      const cheapest = prices.reduce((a, b) => (Number(b) < Number(a) ? b : a));
      priceLine = prices.length === 1 ? ` · ₹${cheapest}` : ` · from ₹${cheapest}`;
    }
    const url = productUrl(base, p.handle || "");
    return {
      id: String(p.id),
      url,
      preview: true,
      text: `🔥 <b><a href="${url}">${esc(p.title || "Product")}</a></b>\n` +
        `Back in stock · ${esc(names + priceLine)}`,
    };
  });
  if (messages.length > MAX_INDIVIDUAL) return sendBatches(env, messages);
  const results = await Promise.all(messages.map(async (message) =>
    await sendTelegram(env, message) ? message.id : null
  ));
  return new Set(results.filter(Boolean));
}

// ---------------------------------------------------------------------------
// Per-collection processing

async function processAdded(env, name, label, products) {
  const seen = await loadSeen(env, name);
  const unique = new Map(products.map((p) => [String(p.id), p]));

  if (seen === null) {
    const currentIds = [...unique.keys()];
    await saveSeen(env, name, currentIds);
    await sendTelegram(env, {
      text:
        `👀 <b>Monitoring started: ${esc(label)}</b>\n` +
        `Now tracking ${currentIds.length} products. You'll be alerted on new additions.`,
    });
    return { summary: `[${name}] seeded ${currentIds.length} products.`, listings: new Map() };
  }

  const fresh = [...unique.values()].filter((p) => !seen.has(String(p.id)));
  let delivered = new Set();
  if (fresh.length) delivered = await notifyAdded(env, label, fresh);

  // Products can slip between pages as the feed changes. Keep their IDs
  // so a later appearance doesn't trigger another listing alert.
  const newSeen = new Set(seen);
  for (const id of delivered) newSeen.add(id);
  if (!setsEqual(newSeen, seen)) await saveSeen(env, name, newSeen);

  const failed = fresh.length - delivered.size;
  return {
    summary: `[${name}] ${fresh.length} new (${delivered.size} delivered${failed ? `, ${failed} retrying` : ""}); ${products.length} in feed.`,
    listings: new Map(fresh.map((p) => [String(p.id), delivered.has(String(p.id))])),
  };
}

async function processRestocked(env, name, label, products, { listings = new Map(), complete = true } = {}) {
  const base = storeBase(env);
  const candidates = new Map();
  const unavailable = new Set();
  for (const p of products) {
    for (const v of p.variants || []) {
      const id = String(v.id);
      if (v.available === false) unavailable.add(id);
      if (v.available === true && isNotifiableVariant(v)) candidates.set(id, { p, v });
    }
  }

  // A missing availability field must never reset the whole catalog.
  if (!candidates.size && !unavailable.size) {
    return `[${name}] no stock data available. Skipping this check.`;
  }

  const seen = await loadSeen(env, name);
  if (seen === null) {
    if (!complete) return `[${name}] waiting for both feeds before seeding.`;
    await saveSeen(env, name, [...candidates.keys()]);
    await sendTelegram(env, {
      text:
        `👀 <b>Monitoring started: ${esc(label)}</b>\n` +
        `Watching for restocks of testers, retail, partials & sets ` +
        `(decants, samples, miniatures and roll-ons excluded). ` +
        `Currently tracking ${candidates.size} in-stock variants.`,
    });
    return `[${name}] first run — seeded ${candidates.size} in-stock variants.`;
  }

  // A listing gets one new product alert. Its first set of bottles establishes
  // the baseline. processAdded owns retries if the listing alert failed.
  const newSeen = new Set(seen);
  const freshIds = [];
  for (const [id, { p }] of candidates) {
    const listed = listings.get(String(p.id));
    if (listed === true) newSeen.add(id);
    else if (listed === undefined && !seen.has(id)) freshIds.push(id);
  }

  // Confirm candidate restocks in real time (.js), one fetch per product.
  const byHandle = new Map();
  for (const id of freshIds) {
    const { p } = candidates.get(id);
    if (!byHandle.has(p.handle)) byHandle.set(p.handle, []);
    byHandle.get(p.handle).push(id);
  }
  const confirmed = [];
  for (const [handle, ids] of byHandle) {
    const live = await liveAvailableVariants(base, handle);
    if (live === null) continue; // couldn't confirm — retry next run
    for (const id of ids) {
      if (live.has(id)) {
        confirmed.push(candidates.get(id));
      }
    }
  }

  let delivered = new Set(); // product-id strings whose alert was delivered
  if (confirmed.length) delivered = await notifyRestocked(env, confirmed);

  // A cached feed can lag behind a sale or a restock. Verify negative
  // changes too, including disagreements between the two collections.
  const possibleSales = [...seen].filter((id) =>
    unavailable.has(id) || (complete && !candidates.has(id))
  );
  // Rotate the starting point every two minutes so repeatedly failed lookups
  // cannot block the rest of a large batch.
  const count = Math.min(possibleSales.length, MAX_SELL_OUT_CHECKS);
  const start = Math.floor(Date.now() / 120_000) * MAX_SELL_OUT_CHECKS;
  for (let i = 0; i < count; i++) {
    const id = possibleSales[(start + i) % possibleSales.length];
    if (await soldOut(base, id)) newSeen.delete(id);
  }
  if (possibleSales.length > count) {
    console.warn(`[${name}] ${possibleSales.length - count} stock checks deferred.`);
  }

  let deliveredVariants = 0;
  for (const { p, v } of confirmed) {
    if (delivered.has(String(p.id))) {
      const id = String(v.id);
      newSeen.add(id);
      deliveredVariants++;
      console.log(`[${name}] Telegram accepted restock for variant ${id}.`);
    }
  }
  if (!setsEqual(newSeen, seen)) await saveSeen(env, name, newSeen);

  return `[${name}] ${confirmed.length} confirmed restock(s) (${deliveredVariants} delivered); ${candidates.size} in stock; ${freshIds.length} candidate(s); ${possibleSales.length} possible sell-out(s).`;
}

// ---------------------------------------------------------------------------
// Entry points

async function runChecks(env) {
  const base = storeBase(env);
  if (!base) {
    console.error("STORE_BASE_URL is not set; cannot fetch.");
    return "STORE_BASE_URL not set.";
  }
  const log = [];
  const feeds = new Map();
  for (const c of COLLECTIONS) {
    try {
      const products = await fetchProducts(`${base}/collections/${c.name}/products.json`, c.maxPages);
      if (c.mode === "added" && !products.length) throw new Error("empty product feed");
      feeds.set(c.mode, products);
    } catch (e) {
      log.push(`[${c.name}] fetch failed: ${e}`);
      console.error(log[log.length - 1]);
    }
  }

  const added = COLLECTIONS.find((c) => c.mode === "added");
  const restocked = COLLECTIONS.find((c) => c.mode === "restocked");
  const arrivals = feeds.get("added");
  let listings = new Map();
  if (arrivals) {
    const result = await processAdded(env, added.name, titleCase(added.name), arrivals);
    log.push(result.summary);
    listings = result.listings;
  }
  if (feeds.size) {
    const products = [...(arrivals || []), ...(feeds.get("restocked") || [])];
    log.push(await processRestocked(env, restocked.name, "Restocks", products, {
      listings, complete: feeds.size === COLLECTIONS.length,
    }));
  }
  const out = log.join("\n");
  console.log(out);
  return out;
}

// Exported for the Node entry point (src/run.mjs) and tests.
export {
  isNotifiableVariant,
  processAdded,
  processRestocked,
  runChecks,
  setsEqual,
  COLLECTIONS,
};
