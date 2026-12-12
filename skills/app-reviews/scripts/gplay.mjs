// Google Play helpers for fetch_reviews.mjs. No network and no dependencies here, so everything is
// unit-testable. Google has no public API for other developers' reviews; these read the same data the
// play.google.com web pages load. Answers are only ever parsed with JSON.parse, never run as code.
//
// Google sends nested arrays without field names, so values are found by position. When a layout is not
// recognised these functions throw: a format change must never look like "no results" or "no reviews".
// The positions come from google-play-scraper (MIT, see THIRD_PARTY_NOTICES.md).

const BASE = 'https://play.google.com';
const PAGE_SIZE = 150;
const REVIEWS_RPC = 'oCPfdb';
const NEWEST = 2;

// Value at a position, or undefined. Strings are not indexed into: 'moved'[0] would pass for a found value.
const at = (data, ...keys) => keys.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), data);

function unexpected(what) {
  return new Error(`Unexpected Google Play answer (${what}). Google may have changed its format or served a consent or block page`);
}

// ---------- requests ----------
export function appPageUrl(id, country) {
  return `${BASE}/store/apps/details?${new URLSearchParams({ id, hl: 'en', gl: country })}`;
}

export function searchUrl(term, country) {
  return `${BASE}/store/search?${new URLSearchParams({ c: 'apps', q: term, hl: 'en', gl: country })}`;
}

// One page of reviews, newest first. token is null for the first page.
export function reviewsRequest(id, country, token) {
  const paging = token ? [PAGE_SIZE, null, token] : [PAGE_SIZE];
  const noFilters = Array(9).fill(null);
  const query = [null, [2, NEWEST, paging, null, noFilters], [id, 7]];
  return {
    url: `${BASE}/_/PlayStoreUi/data/batchexecute?${new URLSearchParams({ rpcids: REVIEWS_RPC, hl: 'en', gl: country })}`,
    body: new URLSearchParams({ 'f.req': JSON.stringify([[[REVIEWS_RPC, JSON.stringify(query), null, 'generic']]]) }),
  };
}

// ---------- pages ----------
// Store pages carry their data in script tags: AF_initDataCallback({key: 'ds:5', hash: '7', data:[...], sideChannel: {}});
function pageData(html, key) {
  const start = html.indexOf(`AF_initDataCallback({key: '${key}'`);
  if (start < 0) throw unexpected(`no ${key} data in the page`);
  const script = html.slice(start, html.indexOf('</script', start));
  const from = script.indexOf('data:') + 'data:'.length;
  const to = script.lastIndexOf(', sideChannel:');
  try { return JSON.parse(script.slice(from, to)); } catch { throw unexpected(`unreadable ${key} data`); }
}

export function parseAppPage(html) {
  const app = at(pageData(html, 'ds:5'), 1, 2);
  const title = at(app, 0, 0);
  if (!title) throw unexpected('no app title');
  return { title, developer: at(app, 68, 0), rating_count: at(app, 51, 2, 1), rating: at(app, 51, 0, 1) };
}

const isApp = (a) => typeof a.id === 'string' && typeof a.title === 'string';

// Search results in Google's order. An exact match is often a featured card outside the list; it goes first.
export function parseSearchPage(html) {
  const sections = at(pageData(html, 'ds:4'), 0, 1);
  if (!Array.isArray(sections)) throw unexpected('no search sections');
  const list = sections.map((s) => at(s, 22, 0)).find((l) => Array.isArray(l) && l.length) || [];
  const apps = list.map((a) => ({ id: at(a, 0, 0, 0), title: at(a, 0, 3), developer: at(a, 0, 14), rating: at(a, 0, 4, 1) })).filter(isApp);
  if (list.length && !apps.length) throw unexpected('search results without names');
  const featured = sections.map((s) => at(s, 23)).filter(Array.isArray)
    .map((c) => ({ id: at(c, 16, 3, 12, 0, 0), title: at(c, 16, 2, 0, 0), developer: at(c, 16, 2, 68, 0), rating: at(c, 16, 2, 51, 0, 1) }))
    .find((a) => isApp(a) && !apps.some((x) => x.id === a.id));
  return featured ? [featured, ...apps] : apps;
}

// ---------- reviews ----------
function reviewDate(stamp) {
  const [seconds, nanos] = Array.isArray(stamp) ? stamp : [];
  return Number.isFinite(seconds) ? new Date(seconds * 1000 + Math.floor((nanos || 0) / 1e6)).toISOString() : '';
}

export function parseReviewsPage(answer) {
  let data;
  try {
    // The answer is JSON behind a )]}' line, with the real payload as a JSON string inside.
    data = JSON.parse(at(JSON.parse(answer.slice(answer.indexOf('\n'))), 0, 2));
  } catch { throw unexpected('unreadable reviews'); }
  if (!Array.isArray(data)) throw unexpected('reviews request refused');
  const rows = data[0] || [];
  const reviews = rows
    .filter((r) => typeof r?.[0] === 'string' && r[2] >= 1 && r[2] <= 5)
    .map((r) => ({
      store: 'google', id: r[0], rating: r[2], title: '', text: typeof r[4] === 'string' ? r[4] : '', version: r[10] || '',
      date: reviewDate(r[5]), author: at(r, 1, 0) || '', thumbs_up: r[6] ?? 0,
    }));
  if (rows.length && !reviews.length) throw unexpected('reviews without id or rating');
  // A rating without words is normal; ten in a row with none means the text sits somewhere else now.
  if (reviews.length >= 10 && !reviews.some((r) => r.text)) throw unexpected('reviews without text');
  return { reviews, token: at(data, 1, 1) || null };
}

// Read pages until the limit. A failure after the first page keeps what was already read and reports why.
export async function collectGoogleReviews(getPage, limit) {
  const byId = new Map();
  let token = null;
  do {
    let page;
    try { page = await getPage(token); } catch (e) {
      if (!byId.size) throw e;
      return { reviews: [...byId.values()], error: e.message };
    }
    const before = byId.size;
    for (const r of page.reviews) if (!byId.has(r.id)) byId.set(r.id, r);
    if (byId.size === before) break;
    token = page.token;
  } while (token && byId.size < limit);
  return { reviews: [...byId.values()].slice(0, limit), error: null };
}
