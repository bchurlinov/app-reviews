// Pure helpers for fetch_reviews.mjs. No network here, so everything is unit-testable.

const REQUEST_RE = new RegExp(
  [
    '\\bi wish\\b', '\\bwish (it|there|you|they)\\b', '\\bplease (add|make|bring|include|let|consider|fix)\\b',
    '\\bwould be (nice|great|awesome|helpful|cool|better)\\b', '\\bit would be great\\b',
    '\\bshould (have|add|let|include|allow|offer|be able)\\b', '\\bmissing\\b',
    '\\bneeds? (a|an|to be able|more|the option|support)\\b', '\\bcan (you|they|we) (add|make|please)\\b',
    '\\badd (a|an|the|some|more) (option|feature|way|setting|mode|ability)\\b', '\\bfeature request\\b',
    '\\bbring back\\b', '\\bif only\\b', '\\bhope (you|they) (add|will|can)\\b', '\\bwant(ed)? (a|an|the) option\\b',
  ].join('|'),
  'i',
);

export function isRequest(text = '') {
  return REQUEST_RE.test(text);
}

const norm = (s = '') => s.toLowerCase().replace(/\s+/g, ' ').trim();

export function toDigest(reviews) {
  const seen = new Set();
  const out = [];
  for (const rv of reviews) {
    const key = norm(rv.text);
    if (!key || seen.has(key)) continue;
    if (rv.rating <= 3 || isRequest(`${rv.title || ''} ${rv.text}`)) {
      seen.add(key);
      out.push({ ...rv, is_request: isRequest(`${rv.title || ''} ${rv.text}`) });
    }
  }
  return out;
}

export function computeStats(reviews, digest) {
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const versions = {};
  let from = null;
  let to = null;
  for (const rv of reviews) {
    if (dist[rv.rating] !== undefined) dist[rv.rating] += 1;
    if (rv.rating <= 2 && rv.version) versions[rv.version] = (versions[rv.version] || 0) + 1;
    const t = Date.parse(rv.date);
    if (!Number.isNaN(t)) {
      if (from === null || t < from) from = t;
      if (to === null || t > to) to = t;
    }
  }
  const avg = reviews.length ? reviews.reduce((a, b) => a + b.rating, 0) / reviews.length : null;
  return {
    fetched: reviews.length,
    kept: digest.length,
    requests_in_digest: digest.filter((d) => d.is_request).length,
    average_rating_of_fetched: avg === null ? null : Math.round(avg * 100) / 100,
    rating_distribution: dist,
    date_range: { from: from === null ? null : new Date(from).toISOString(), to: to === null ? null : new Date(to).toISOString() },
    // Top 10 versions behind 1-2 star reviews.
    low_rating_versions: Object.fromEntries(Object.entries(versions).sort((a, b) => b[1] - a[1]).slice(0, 10)),
  };
}

const tokens = (s) => norm(s).replace(/[^\p{L}\p{N} ]/gu, ' ').split(' ').filter((t) => t.length >= 3);

export function matchConfidence(query, title) {
  if (!title) return 'low';
  const q = norm(query);
  const t = norm(title);
  if (t.includes(q)) return 'high';
  const qt = tokens(query);
  if (!qt.length) return 'low';
  const tt = new Set(tokens(title));
  const hits = qt.filter((x) => tt.has(x)).length;
  return hits / qt.length >= 0.5 ? 'high' : 'low';
}

export function parseInput(raw) {
  const s = String(raw).trim();
  let m;
  if (/^\d{6,}$/.test(s)) return { apple_id: s };
  if ((m = s.match(/apps\.apple\.com\/.*?\/id(\d+)/i))) return { apple_id: m[1] };
  if ((m = s.match(/play\.google\.com\/.*[?&]id=([\w.]+)/i))) return { google_id: m[1] };
  if (/^[a-z][\w]*(\.[\w]+)+$/i.test(s) && !/\s/.test(s)) return { google_id: s };
  return { name: s };
}

const lbl = (x) => (x && typeof x === 'object' ? x.label ?? '' : x ?? '');

export function normalizeAppleEntries(json) {
  let entries = json?.feed?.entry;
  if (!entries) return [];
  if (!Array.isArray(entries)) entries = [entries];
  // Old feed format put the app itself as entry[0]; it has no im:rating, so skip anything without one.
  return entries
    .filter((e) => e && e['im:rating'])
    .map((e) => ({
      store: 'apple',
      id: lbl(e.id),
      rating: Number(lbl(e['im:rating'])),
      title: lbl(e.title),
      text: lbl(e.content),
      version: lbl(e['im:version']),
      date: lbl(e.updated),
      author: lbl(e.author?.name),
    }));
}

export function slugify(s) {
  return norm(s).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'app';
}

const DEV_STOP = new Set(['inc', 'llc', 'ltd', 'limited', 'gmbh', 'corp', 'corporation', 'company', 'the', 'apps', 'app',
  'mobile', 'studio', 'studios', 'software', 'technologies', 'technology', 'tech', 'labs', 'games', 'group', 'media',
  'digital', 'com', 'net', 'llp', 'pty', 'sas', 'srl', 'and', 'for', 'interactive', 'solutions', 'global']);
const devTokens = (s) => tokens(String(s || '').replace(/\./g, ' ')).filter((t) => !DEV_STOP.has(t));

// True when two developer names plausibly belong to the same company (shared distinctive token).
export function developerMatch(a, b) {
  const ta = devTokens(a);
  const tb = new Set(devTokens(b));
  return ta.some((t) => tb.has(t));
}

// Compact, Claude-friendly digest: one numbered line per review, so quotes can cite #N.
export function formatDigestMd(app, digest) {
  // Show the storefront only when App Store reviews come from more than one country.
  const multi = new Set(digest.filter((r) => r.store === 'apple' && r.country).map((r) => r.country)).size > 1;
  const lines = digest.map((r, i) => {
    const tag = [r.store === 'apple' ? 'A' : 'G', multi && r.store === 'apple' ? r.country : null, `★${r.rating}`, r.version ? `v${r.version}` : null,
      (r.date || '').slice(0, 10) || null, r.is_request ? 'REQ' : null].filter(Boolean).join(' ');
    const body = [r.title, r.text].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();
    return `#${i + 1} [${tag}] ${body}`;
  });
  return `# ${app}: filtered reviews (${digest.length})\nFormat: #N [A=App Store (+country when several)|G=Google Play, stars, version, date, REQ=request phrase] title — text\n\n${lines.join('\n')}\n`;
}

// Merge review lists (e.g. several App Store countries), keeping the first copy of each store+id.
export function mergeReviews(...lists) {
  const seen = new Set();
  const out = [];
  for (const r of lists.flat()) {
    const k = `${r.store}:${r.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

const BLOCK_RE = /^\s*>\s*["“](.+)["”]/;
// Opens after start/space/(/*/_ and closes before space or punctuation; content may not start or end
// with a space, so the text *between* two quoted names is never mistaken for a quote.
const INLINE_RE = /(?:^|[\s(*_])["“]([^\s"“”][^"“”\n]*?[^\s"“”])["”](?=[\s.,;:!?)*_—–-]|$)/gm;

// Quotes a report presents as review text: blockquote lines, and inline quotes of 4+ words.
export function extractQuotes(md, skip = []) {
  const skipSet = new Set(skip.map(norm));
  const block = [];
  const inline = [];
  for (const line of md.split('\n')) {
    const m = line.match(BLOCK_RE);
    if (m) { block.push(m[1].replace(/["”]\s*[—–-]\s*#.*$/, '').trim()); continue; }
    for (const im of line.matchAll(INLINE_RE)) {
      const q = im[1].trim();
      if (q.split(/\s+/).length >= 4 && !skipSet.has(norm(q))) inline.push(q);
    }
  }
  return { block, inline };
}

function tallySection(digest, themes = {}) {
  const kept = digest.length;
  return Object.entries(themes).map(([name, ids]) => {
    const uniq = [...new Set(ids.map(Number))];
    const valid = uniq.filter((n) => n >= 1 && n <= kept);
    const rows = valid.map((n) => digest[n - 1]);
    const stars = {};
    for (const r of rows) stars[r.rating] = (stars[r.rating] || 0) + 1;
    const mostly = Object.entries(stars).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
    return {
      name,
      count: valid.length,
      share: kept ? Math.round((valid.length / kept) * 1000) / 10 : 0,
      apple: rows.filter((r) => r.store === 'apple').length,
      google: rows.filter((r) => r.store === 'google').length,
      mostly: mostly ? `${mostly[0]}★` : '-',
      invalid: uniq.filter((n) => !(n >= 1 && n <= kept)),
    };
  }).sort((a, b) => b.count - a.count);
}

// themes = { complaints: {name: [#N...]}, requests: {name: [#N...]}, unspecified: [#N...] }
export function tallyThemes(digest, themes) {
  const used = new Set([
    ...Object.values(themes.complaints || {}).flat(),
    ...Object.values(themes.requests || {}).flat(),
    ...(themes.unspecified || []),
  ].map(Number));
  return {
    kept: digest.length,
    complaints: tallySection(digest, themes.complaints),
    requests: tallySection(digest, themes.requests),
    unspecified: new Set((themes.unspecified || []).map(Number)).size,
    unassigned: digest.filter((_, i) => !used.has(i + 1)).length,
  };
}

export function formatTallyMd(t) {
  const table = (rows) => ['| # | Theme | Reviews | Share of kept | Stores | Mostly ★ |', '|---|---|---|---|---|---|',
    ...rows.map((r, i) => `| ${i + 1} | ${r.name} | ${r.count} | ${r.share.toFixed(1)}% | A ${r.apple} / G ${r.google} | ${r.mostly} |`)].join('\n');
  const bad = [...t.complaints, ...t.requests].filter((r) => r.invalid.length);
  return [
    `Kept reviews: ${t.kept} · unspecified dissatisfaction: ${t.unspecified} · not assigned to any theme: ${t.unassigned}`,
    '', '## Complaints', table(t.complaints), '', '## Feature requests', table(t.requests),
    ...(bad.length ? ['', 'WARNING: ids outside 1..' + t.kept + ': ' + bad.map((r) => `${r.name} → ${r.invalid.join(', ')}`).join('; ')] : []),
    '',
  ].join('\n');
}

// Apple's review feed sometimes answers with a valid but empty feed for every app (throttling or the
// feed being switched off). An app with 50+ ratings that yields zero reviews is treated as "feed down"
// rather than "no reviews", so the caller can warn instead of reporting silence.
export function isAppleFeedDown(fetched, ratingCount) {
  return fetched === 0 && Number(ratingCount) >= 50;
}
