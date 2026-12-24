#!/usr/bin/env node
// HMT watch stock tracker. Zero dependencies, Node 18+.
//   node tracker.mjs             one check, meant to be run by a scheduler
//   node tracker.mjs --selftest  parser and backoff checks, no network
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const SITE = 'https://www.hmtwatches.in';
const MIN = 60_000;
const env = process.env;
const list = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
const cfg = {
  stateFile: env.STATE_FILE || new URL('./state.json', import.meta.url),
  listPages: list(env.LIST_PAGES || '/,/all_product'),
  watch: list(env.WATCH).map((k) => k.toLowerCase()),
  gapMs: Number(env.GAP_MS || 6000),
  maxBudget: Number(env.MAX_BUDGET || 8),
  userAgent: env.USER_AGENT || 'Mozilla/5.0 (compatible; hmt-stock-tracker/1.0; personal stock alert)',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idOf = (url) => url.match(/\/product-(\d+)-/)?.[1];
const decode = (s) =>
  s.replace(/&#0?39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

function matchesWatch(text, watch = cfg.watch) {
  const t = text.toLowerCase().replace(/-/g, ' ');
  return watch.length === 0 || watch.some((k) => t.includes(k));
}

// Listing cards: add_cart(ID,..) means buyable, notifyMe(ID) means out of stock.
function parseListing(html) {
  const ids = (re) => new Set([...html.matchAll(re)].map((m) => m[1]));
  const inIds = ids(/add_cart\((\d+)/g);
  const outIds = ids(/notifyMe\((\d+)\)/g);
  const card =
    /href\s*=\s*"(https?:\/\/[^"]*\/product-(\d+)-([^"]*))"\s*class="bc_p_img">\s*<img(?:[^>]*?alt="([^"]*)")?[^>]*>(?:[\s\S]{0,800}?RS\.\s*([\d,.]+))?/g;
  const found = {};
  for (const [, url, id, slug, alt, price] of html.matchAll(card)) {
    if (inIds.has(id) === outIds.has(id)) continue; // neither or both: unknown, never guess
    const name = alt ? decode(alt) : slug.replace(/-/g, ' ').toUpperCase(); // some pages carry no alt text
    found[id] = { name, url, price: price ?? null, inStock: inIds.has(id) };
  }
  return found;
}

function parseProduct(html, url) {
  const id = idOf(url);
  const canBuy = /class="[^"]*update_cart_product/.test(html);
  const soldOut = /onclick="notifyMe\(\d+\)"/.test(html);
  if (!id || canBuy === soldOut) return {};
  const name = html.match(/class="product-title">([^<]*)/)?.[1] ?? url.split('/').pop();
  const price = html.match(/discountPrice[\s\S]{0,400}?<\/span>\s*([\d,.]+)\s*<\/h4>/)?.[1] ?? null;
  return { [id]: { name: decode(name), url, price, inStock: canBuy } };
}

function retryAfterMs(header, now = Date.now()) {
  if (!header) return 0;
  const secs = Number(header);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - now;
  return ms > 0 ? ms : 0;
}

// 15 min, 30, 60 ... capped at 6 h, never shorter than what the server asked for.
function pauseMs(strikes, retryAfter = 0) {
  return Math.max(retryAfter, Math.min(360 * MIN, 15 * MIN * 2 ** (strikes - 1)));
}

class Throttled extends Error {
  constructor(status, retryAfter) {
    super(`HTTP ${status}`);
    this.retryAfter = retryAfter;
  }
}

let lastFetch = 0;
async function get(path) {
  const wait = lastFetch + cfg.gapMs * (0.75 + Math.random() * 0.5) - Date.now();
  if (wait > 0) await sleep(wait);
  const url = new URL(path, SITE).href;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': cfg.userAgent, Accept: 'text/html,application/xml' },
      signal: AbortSignal.timeout(30_000),
    });
    if ([429, 403, 503].includes(res.status)) {
      throw new Throttled(res.status, retryAfterMs(res.headers.get('retry-after')));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (e) {
    if (e instanceof Throttled) throw e;
    console.warn(`skip ${url}: ${e.message}`);
    return null;
  } finally {
    lastFetch = Date.now();
  }
}

async function send(name, url, init) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return true;
  } catch (e) {
    console.error(`${name} send failed: ${e.message}`);
    return false;
  }
}

// True when at least one channel accepted the message. No channel configured = print only.
async function notify(text) {
  console.log(`\n${text}\n`);
  const jobs = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    jobs.push(
      send('telegram', `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
      }),
    );
  }
  if (env.CALLMEBOT_PHONE && env.CALLMEBOT_APIKEY) {
    const q = new URLSearchParams({ phone: env.CALLMEBOT_PHONE, text, apikey: env.CALLMEBOT_APIKEY });
    jobs.push(send('whatsapp', `https://api.callmebot.com/whatsapp.php?${q}`));
  }
  if (jobs.length === 0) return true;
  return (await Promise.all(jobs)).some(Boolean);
}

const line = (p) => `• ${p.name}${p.price ? ` (Rs ${p.price})` : ''}\n  ${p.url}`;

function loadState() {
  const blank = { products: {}, sitemap: [], sitemapAt: 0, cursor: 0, budget: 4, strikes: 0, pauseUntil: 0, healthAt: 0 };
  try {
    return { ...blank, ...JSON.parse(readFileSync(cfg.stateFile, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return blank;
  }
}

async function main() {
  const state = loadState();
  const now = Date.now();
  if (now < state.pauseUntil) {
    console.log(`backing off until ${new Date(state.pauseUntil).toISOString()}, skipping this run`);
    return;
  }

  const seen = {};
  let throttled = null;
  try {
    for (const page of cfg.listPages) {
      const html = await get(page);
      if (html) Object.assign(seen, parseListing(html));
    }
    if (now - state.sitemapAt > 24 * 60 * MIN) {
      const xml = await get('/sitemap.xml');
      const urls = [...(xml ?? '').matchAll(/<loc>([^<]*\/product-\d+-[^<]*)<\/loc>/g)].map((m) => m[1]);
      if (urls.length) {
        state.sitemap = [...new Map(urls.map((u) => [idOf(u), u])).values()];
        state.sitemapAt = now;
      }
    }
    // Product pages are the expensive part, so only `budget` of them per run, rotating.
    const pool = state.sitemap.filter((u) => !seen[idOf(u)] && matchesWatch(u));
    const take = Math.min(state.budget, pool.length);
    for (let i = 0; i < take; i++) {
      const url = pool[state.cursor % pool.length];
      const html = await get(url);
      state.cursor++;
      if (html) Object.assign(seen, parseProduct(html, url));
    }
    state.cursor = pool.length ? state.cursor % pool.length : 0;
  } catch (e) {
    if (!(e instanceof Throttled)) throw e;
    throttled = e;
  }

  if (throttled) {
    state.strikes++;
    state.budget = Math.max(1, state.budget >> 1);
    state.pauseUntil = Date.now() + pauseMs(state.strikes, throttled.retryAfter);
    console.warn(`${throttled.message}: strike ${state.strikes}, budget ${state.budget}, paused until ${new Date(state.pauseUntil).toISOString()}`);
  } else {
    state.strikes = 0;
    state.budget = Math.min(cfg.maxBudget, state.budget + 1);
  }

  const firstRun = Object.keys(state.products).length === 0;
  const alerts = [];
  for (const [id, p] of Object.entries(seen)) {
    if (p.inStock && !state.products[id]?.inStock && matchesWatch(`${p.name} ${p.url}`)) alerts.push(id);
    state.products[id] = { ...p, checked: new Date().toISOString() };
  }
  const total = Object.keys(seen).length;
  console.log(`checked ${total} products, ${alerts.length} newly in stock, budget ${state.budget}`);

  let delivered = true;
  if (firstRun && total) {
    const head = `HMT tracker is live. ${total} products checked, ${alerts.length} in stock right now.`;
    delivered = await notify([head, ...alerts.slice(0, 15).map((id) => line(seen[id]))].join('\n'));
  } else {
    for (let i = 0; i < alerts.length; i += 15) {
      const chunk = alerts.slice(i, i + 15).map((id) => line(seen[id]));
      delivered = (await notify(['HMT in stock now', ...chunk].join('\n'))) && delivered;
    }
  }
  // An alert nobody received must fire again next run.
  if (!delivered) for (const id of alerts) state.products[id].inStock = false;

  // A scraper that sees nothing, or is locked out for hours, should say so. Once a day.
  const blind = !throttled && total === 0 ? 'found no products. The site layout may have changed.' : null;
  const locked = state.strikes >= 4 ? `is rate limited, paused until ${new Date(state.pauseUntil).toISOString()}.` : null;
  if ((blind || locked) && now - state.healthAt > 24 * 60 * MIN) {
    if (await notify(`HMT tracker ${blind || locked}`)) state.healthAt = now;
  }

  writeFileSync(cfg.stateFile, JSON.stringify(state, null, 1));
}

function selftest() {
  const card = (id, name, stock) => `
    <a href = "https://www.hmtwatches.in/product-${id}-slug-${id}" class="bc_p_img">
      <img src="x.jpg" class loading="lazy" alt="${name}" /></a>
    <div class="bc_p_detail"><a href class="bc_p_name"><span>short..</span></a><p>RS. 2499</p></div>
    <span class="pointer" onclick="${stock}"><i></i></span>`;
  const noAlt = `<a href = "https://www.hmtwatches.in/product-55-hmt-pilot-blue" class="bc_p_img">
    <img src="x.jpg" class /></a><p>RS. 1,999</p><span onclick="notifyMe(55)"></span>`;
  const listing =
    noAlt +
    card(1178, 'HMT  Men&#039;s Gandaberunda', "add_cart(1178,'1')") +
    card(1262, 'HMT Tareeq', 'notifyMe(1262)') +
    card(999, 'No button', 'getProductDetails(999)') +
    'function add_cart(product_id,product_qty){} function notifyMe(id) {}';
  const got = parseListing(listing);
  assert.deepEqual(Object.keys(got), ['55', '1178', '1262']);
  assert.deepEqual(got[55], { name: 'HMT PILOT BLUE', url: 'https://www.hmtwatches.in/product-55-hmt-pilot-blue', price: '1,999', inStock: false });
  assert.equal(got[1178].inStock, true);
  assert.equal(got[1178].name, "HMT Men's Gandaberunda");
  assert.equal(got[1178].price, '2499');
  assert.equal(got[1262].inStock, false);

  const url = 'https://www.hmtwatches.in/product-1178-hmt-mens-gandaberunda-jgsl-01';
  const page = (action) => `<h3 class="product-title">HMT A &amp; B</h3>
    <h4 class="price discountPrice"><span>MRP </span> <span><i></i></span> 2499</h4>
    <div class="action">${action}</div> function notifyMe(id) {}`;
  const buyable = parseProduct(page('<a class="add-to-cart btn update_cart_product">add</a>'), url)[1178];
  assert.deepEqual(buyable, { name: 'HMT A & B', url, price: '2499', inStock: true });
  assert.equal(parseProduct(page('<a onclick="notifyMe(1178)">Notify</a>'), url)[1178].inStock, false);
  assert.deepEqual(parseProduct(page(''), url), {}, 'no marker means unknown, not out of stock');
  assert.deepEqual(parseProduct('<html>429 Too Many Requests</html>', url), {});

  assert.equal(pauseMs(1), 15 * MIN);
  assert.equal(pauseMs(3), 60 * MIN);
  assert.equal(pauseMs(20), 360 * MIN);
  assert.equal(pauseMs(1, 40 * MIN), 40 * MIN);
  assert.equal(retryAfterMs('120'), 120_000);
  assert.equal(retryAfterMs('Thu, 01 Jan 2026 00:10:00 GMT', Date.parse('2026-01-01T00:00:00Z')), 10 * MIN);
  assert.equal(retryAfterMs(null), 0);

  assert.equal(matchesWatch('https://x/product-1-hmt-janata-deluxe', ['janata deluxe']), true);
  assert.equal(matchesWatch('HMT Pilot', ['janata']), false);
  assert.equal(matchesWatch('anything', []), true);
  console.log('selftest ok');
}

if (process.argv.includes('--selftest')) selftest();
else await main();
