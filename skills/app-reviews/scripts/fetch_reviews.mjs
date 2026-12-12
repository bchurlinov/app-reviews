#!/usr/bin/env node
// Fetch recent App Store + Google Play reviews for one or more apps, filter them to
// complaints and feature requests, and write raw + digest + stats JSON per app.
//
// Usage:
//   node fetch_reviews.mjs "Calm" "Headspace" [--country us | --country us,gb,ca]
//                          [--store both|apple|google] [--limit 500] [--min-apple 300] [--no-expand]
//                          [--out ./app-reviews]
// App Store reviews come from the iTunes reviews endpoint, then the RSS feed, then the public review
// pages, each used only when the one before gives nothing. When the listed countries give fewer
// than --min-apple App Store reviews, more English-language storefronts are added (gb, ca, au, ie, nz, in)
// until the minimum is met, unless --no-expand is given.
// Inputs may be names, App Store IDs/URLs, or Play package names/URLs.
// To pin one app across both stores, join the two with "|":  "571800810|com.calm.android"

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  toDigest, computeStats, matchConfidence, parseInput, normalizeAppleEntries, slugify,
  developerMatch, formatDigestMd, mergeReviews, isAppleFeedDown, parseApplePageReviews,
  appleStorefront, collectAppleRows, firstWithReviews, appleRowsUrl,
} from './lib.mjs';
import {
  appPageUrl, searchUrl, reviewsRequest, parseAppPage, parseSearchPage, parseReviewsPage, collectGoogleReviews,
} from './gplay.mjs';

const EXPAND_COUNTRIES = ['gb', 'ca', 'au', 'ie', 'nz', 'in'];

function parseArgs(argv) {
  const opts = { countries: ['us'], store: 'both', limit: 500, minApple: 300, expand: true, out: './app-reviews', apps: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--country' || a === '--countries') opts.countries = argv[++i].toLowerCase().split(',').map((c) => c.trim()).filter(Boolean);
    else if (a === '--min-apple') opts.minApple = Number(argv[++i]);
    else if (a === '--no-expand') opts.expand = false;
    else if (a === '--store') opts.store = argv[++i].toLowerCase();
    else if (a === '--limit') opts.limit = Number(argv[++i]);
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
    else opts.apps.push(a);
  }
  if (!opts.apps.length) { console.error(HELP); process.exit(2); }
  opts.country = opts.countries[0];
  if (!['both', 'apple', 'google'].includes(opts.store)) { console.error('--store must be both, apple or google'); process.exit(2); }
  return opts;
}

const HELP = 'Usage: node fetch_reviews.mjs "<app>" ["<app>" ...] [--country us[,gb,...]] [--store both|apple|google] [--limit 500] [--min-apple 300] [--no-expand] [--out ./app-reviews]';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, label, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(1000 * 2 ** i);
    }
  }
  throw new Error(`${label}: ${last?.message || last}`);
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (app-reviews skill)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const text = await res.text();
  return text.trim() ? JSON.parse(text) : {};
}

// ---------- Apple ----------
async function resolveApple(input, country) {
  if (input.apple_id) {
    const j = await withRetry(() => getJson(`https://itunes.apple.com/lookup?id=${input.apple_id}&country=${country}`), 'apple lookup');
    const a = j.results?.[0];
    return a ? { id: String(a.trackId), title: a.trackName, developer: a.artistName, rating_count: a.userRatingCount, rating: a.averageUserRating, confidence: 'high' } : null;
  }
  if (!input.name) return null;
  const j = await withRetry(() => getJson(`https://itunes.apple.com/search?term=${encodeURIComponent(input.name)}&entity=software&country=${country}&limit=5`), 'apple search');
  const results = j.results || [];
  // Prefer the first result whose title matches the query; fall back to the top result.
  const a = results.find((x) => matchConfidence(input.name, x.trackName) === 'high') || results[0];
  if (!a) return null;
  return {
    id: String(a.trackId), title: a.trackName, developer: a.artistName,
    rating_count: a.userRatingCount, rating: a.averageUserRating,
    confidence: matchConfidence(input.name, a.trackName),
    alternatives: results.filter((x) => x !== a).slice(0, 3).map((x) => `${x.trackName} (${x.artistName}) id${x.trackId}`),
  };
}

// First choice: the endpoint the iTunes app used for its review list. Newest first, 100 per call.
async function fetchAppleRows(id, country, limit) {
  const storefront = appleStorefront(country);
  if (!storefront) return [];
  return collectAppleRows(async (start, end) => {
    const url = appleRowsUrl(id, country, start, end);
    const json = await withRetry(async () => {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (app-reviews skill)', 'X-Apple-Store-Front': storefront } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.json();
    }, 'apple reviews');
    await sleep(500);
    return json;
  }, limit, country);
}

// Second choice: the RSS feed.
async function fetchAppleFeed(id, country, limit) {
  const all = [];
  const pages = Math.min(10, Math.ceil(limit / 50));
  // The feed randomly serves an empty page (even page 1), so retry empties and only stop after two
  // empty pages in a row. A short page is not the end either.
  let emptyRun = 0;
  for (let p = 1; p <= pages && emptyRun < 2; p++) {
    const url = `https://itunes.apple.com/${country}/rss/customerreviews/page=${p}/id=${id}/sortby=mostrecent/json`;
    let batch = [];
    for (let attempt = 0; attempt < 3 && !batch.length; attempt++) {
      if (attempt) await sleep(800 * attempt);
      const j = await withRetry(() => getJson(url), `apple reviews page ${p}`);
      batch = normalizeAppleEntries(j).map((r) => ({ ...r, country }));
    }
    emptyRun = batch.length ? 0 : emptyRun + 1;
    all.push(...batch);
    await sleep(300);
  }
  return all.slice(0, limit);
}

// Last resort, when neither full source answers: the public reviews page of one storefront (about 10 Apple-selected
// reviews, not the newest). Only 1-3 star reviews come back; see parseApplePageReviews.
async function fetchApplePage(id, country, platform) {
  const url = `https://apps.apple.com/${country}/app/id${id}?see-all=reviews${platform ? `&platform=${platform}` : ''}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (app-reviews skill)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return parseApplePageReviews(await res.text(), country);
}

// ---------- Google ----------
// The page text, or null when Google says the app doesn't exist.
async function getGoogle(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { 'User-Agent': 'Mozilla/5.0 (app-reviews skill)' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function resolveGoogle(input, country, appleTitle) {
  if (input.google_id) {
    const a = await withRetry(async () => {
      const html = await getGoogle(appPageUrl(input.google_id, country));
      return html === null ? null : parseAppPage(html);
    }, 'google app');
    return a && { id: input.google_id, ...a, confidence: 'high' };
  }
  const term = input.name || appleTitle;
  if (!term) return null;
  const results = (await withRetry(async () => parseSearchPage(await getGoogle(searchUrl(term, country)) ?? ''), 'google search')).slice(0, 5);
  const a = results.find((x) => matchConfidence(term, x.title) === 'high') || results[0];
  if (!a) return null;
  return {
    ...a,
    confidence: matchConfidence(term, a.title),
    alternatives: results.filter((x) => x !== a).slice(0, 3).map((x) => `${x.title} (${x.developer}) ${x.id}`),
  };
}

function fetchGoogle(appId, country, limit) {
  return collectGoogleReviews((token) => withRetry(async () => {
    const { url, body } = reviewsRequest(appId, country, token);
    return parseReviewsPage(await getGoogle(url, { method: 'POST', body }) ?? '');
  }, 'google reviews'), limit);
}

// ---------- main ----------
async function processApp(raw, opts, dateDir) {
  // "appleId|googleId" lets the caller pin both stores explicitly.
  const parts = String(raw).split('|').map((s) => s.trim()).filter(Boolean);
  const input = Object.assign({}, ...parts.map(parseInput));
  const summary = { input: raw, country: opts.countries.join(','), stores: {} };
  const reviews = [];

  let apple = null;
  if (opts.store !== 'google') {
    try {
      apple = await resolveApple(input, opts.country);
      if (!apple) summary.stores.apple = { found: false, note: 'no App Store match' };
      else {
        // Fetch every requested country, then top up from other English storefronts if the sample is thin.
        let rv = [];
        const byCountry = {};
        const queue = [...opts.countries];
        const extra = opts.expand ? EXPAND_COUNTRIES.filter((c) => !opts.countries.includes(c)) : [];
        const added = [];
        const sources = {};
        while (queue.length || (extra.length && rv.length < opts.minApple)) {
          const c = queue.length ? queue.shift() : extra.shift();
          if (!opts.countries.includes(c)) added.push(c);
          const { reviews: got, source } = await firstWithReviews([
            ['itunes reviews endpoint', () => fetchAppleRows(apple.id, c, opts.limit)],
            ['rss feed', () => fetchAppleFeed(apple.id, c, opts.limit)],
          ]);
          if (source) sources[c] = source;
          const before = rv.length;
          rv = mergeReviews(rv, got);
          byCountry[c] = rv.length - before;
          // Nothing at all from an app that has ratings: the sources are down, not thin. Topping up from
          // other countries would only repeat the empty answer, so stop adding countries.
          if (rv.length === 0 && isAppleFeedDown(0, apple.rating_count)) extra.length = 0;
        }
        reviews.push(...rv);
        summary.stores.apple = { found: true, ...apple, fetched: rv.length, by_country: byCountry, source_by_country: sources };
        if (isAppleFeedDown(rv.length, apple.rating_count)) {
          summary.stores.apple.feed_unavailable = true;
          // Each storefront's page shows a different ~10 reviews, and the iPhone view of the first
          // storefront another set, so read them all (spaced out) and keep the 1-3 star ones.
          const pages = [[opts.countries[0], null], [opts.countries[0], 'iphone'],
            ...[...new Set([...opts.countries.slice(1), ...(opts.expand ? EXPAND_COUNTRIES : [])])]
              .filter((c) => c !== opts.countries[0]).map((c) => [c, null])];
          let pageRv = [];
          const pageBy = {};
          for (const [c, platform] of pages) {
            const got = await fetchApplePage(apple.id, c, platform).catch(() => []);
            const before = pageRv.length;
            pageRv = mergeReviews(pageRv, got);
            const key = platform ? `${c}-${platform}` : c;
            pageBy[key] = pageRv.length - before;
            await sleep(1000);
          }
          reviews.push(...pageRv);
          Object.assign(summary.stores.apple, { page_reviews: pageRv.length, page_by_country: pageBy });
          summary.stores.apple.note = `FEED UNAVAILABLE: Apple's reviews endpoint and RSS feed returned no reviews although the app has ${Number(apple.rating_count).toLocaleString('en-US')} ratings. ` +
            (pageRv.length
              ? `Fallback: ${pageRv.length} Apple-selected 1-3★ reviews from ${pages.length} public review pages (not newest; a small sample, not representative)`
              : 'The public review pages gave no 1-3★ reviews either, so App Store reviews are missing from this run');
        } else {
          summary.stores.apple.note = `from ${[...new Set(Object.values(sources))].join(' and ')}`;
        }
        if (rv.length && added.length) {
          summary.stores.apple.note += `; only ${Object.entries(byCountry).filter(([c]) => opts.countries.includes(c)).reduce((a, [, n]) => a + n, 0)} App Store reviews in ${opts.countries.join(',')}; added ${added.join(',')} to reach ${rv.length}`;
        }
      }
    } catch (e) { summary.stores.apple = { found: false, error: e.message }; }
  }

  if (opts.store !== 'apple' && !(input.apple_id && !input.google_id && !input.name && !apple)) {
    try {
      const g = await resolveGoogle(input, opts.country, apple?.title);
      if (!g) summary.stores.google = { found: false, note: 'no Google Play match' };
      else {
        // An App Store ID searched on Play by its Apple title: judge the match against that title.
        if (!input.name && !input.google_id && apple) g.confidence = matchConfidence(apple.title, g.title);
        // Same name, different company (e.g. an iOS-only app with a Play look-alike): flag it.
        if (!input.google_id && apple && !developerMatch(apple.developer, g.developer)) {
          g.confidence = 'low';
          g.note = `developer differs from App Store ("${apple.developer}" vs "${g.developer}"); may be a different app`;
        }
        const { reviews: rv, error } = await fetchGoogle(g.id, opts.country, opts.limit);
        if (error) g.note = [g.note, `stopped early after ${rv.length} reviews: ${error}`].filter(Boolean).join('; ');
        reviews.push(...rv);
        summary.stores.google = { found: true, ...g, fetched: rv.length };
      }
    } catch (e) { summary.stores.google = { found: false, error: e.message }; }
  }

  const name = apple?.title || summary.stores.google?.title || input.name || raw;
  const slug = slugify(name.split(/[:\-–—|]/)[0]);
  const dir = path.join(dateDir, slug);
  await fs.mkdir(dir, { recursive: true });

  const digest = toDigest(reviews);
  const stats = { app: name, ...summary, generated_at: new Date().toISOString(), overall: computeStats(reviews, digest), by_store: {} };
  for (const store of ['apple', 'google']) {
    const r = reviews.filter((x) => x.store === store);
    if (r.length) stats.by_store[store] = computeStats(r, digest.filter((x) => x.store === store));
  }
  stats.match_confidence = Object.values(summary.stores).some((s) => s.found && s.confidence === 'low') ? 'low' : 'high';
  stats.apple_feed_unavailable = Boolean(summary.stores.apple?.feed_unavailable);
  stats.apple_page_reviews = summary.stores.apple?.page_reviews || 0;

  const write = (f, d) => fs.writeFile(path.join(dir, f), JSON.stringify(d, null, 2));
  await Promise.all([
    write('raw-apple.json', reviews.filter((x) => x.store === 'apple')),
    write('raw-google.json', reviews.filter((x) => x.store === 'google')),
    write('digest.json', digest),
    fs.writeFile(path.join(dir, 'digest.md'), formatDigestMd(name, digest)),
    write('stats.json', stats),
  ]);

  const line = Object.entries(summary.stores).map(([s, v]) => (v.found
    ? `${s}: "${v.title}" by ${v.developer} [${v.confidence}] ${v.fetched} reviews${v.note ? ` (${v.note})` : ""}`
    : `${s}: ${v.error ? `FETCH FAILED (${v.error})` : `NOT FOUND (${v.note})`}`)).join(' | ');
  console.log(`• ${raw} → ${line} | digest ${digest.length}/${reviews.length} | match ${stats.match_confidence}\n  ${dir}`);
  return { dir, stats };
}

const opts = parseArgs(process.argv.slice(2));
const dateDir = path.join(opts.out, new Date().toISOString().slice(0, 10));
const results = [];
for (const app of opts.apps) results.push(await processApp(app, opts, dateDir));
console.log(`\nDone. Output folder: ${path.resolve(dateDir)}`);
if (results.some((r) => r.stats.match_confidence === 'low')) {
  console.log('WARNING: at least one app matched with LOW confidence. Check the titles above before analysing.');
}
const feedDown = results.filter((r) => r.stats.apple_feed_unavailable).map((r) => r.stats.app);
if (feedDown.length) {
  console.log(`WARNING: Apple's reviews endpoint and RSS feed returned nothing for ${feedDown.join(', ')}, although these apps have ratings.`);
  console.log('         App Store coverage falls back to Apple-selected 1-3★ reviews from the public review pages (a small');
  console.log('         sample, not the newest; tagged A-page in digest.md). Where that found none, results are Google Play only.');
  console.log('         Both are undocumented and can go empty; retry later for the full App Store sample.');
}
