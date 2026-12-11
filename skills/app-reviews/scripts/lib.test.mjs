import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isRequest, toDigest, computeStats, matchConfidence,
  parseInput, normalizeAppleEntries, slugify,
  appleStorefront, parseAppleRows, collectAppleRows, firstWithReviews, appleRowsUrl,
} from './lib.mjs';

const r = (rating, text, extra = {}) => ({
  store: 'apple', id: String(Math.random()), rating, title: '', text,
  version: '1.0', date: '2026-12-01T00:00:00Z', author: 'a', ...extra,
});

test('isRequest detects feature-request phrasing', () => {
  for (const t of [
    'I wish it had dark mode',
    'Please add a widget',
    'It would be nice to export data',
    'You should add Apple Watch support',
    'Missing offline mode',
    'Can you add sleep stories for kids?',
    'Need to be able to sync with Garmin',
    'Bring back the old timer!',
  ]) assert.equal(isRequest(t), true, t);
});

test('isRequest ignores plain praise and complaints', () => {
  for (const t of ['Love this app, five stars', 'Crashes every time I open it', 'Great value'])
    assert.equal(isRequest(t), false, t);
});

test('toDigest keeps low ratings and requests, drops praise and dupes', () => {
  const input = [
    r(5, 'Love it so much'),
    r(5, 'Great app but I wish it had a widget'),
    r(2, 'Too expensive for what it is'),
    r(2, 'Too expensive for what it is  '),
    r(3, 'Meh'),
    r(4, 'Fine'),
  ];
  const d = toDigest(input);
  assert.deepEqual(d.map((x) => x.text.trim()), [
    'Great app but I wish it had a widget',
    'Too expensive for what it is',
    'Meh',
  ]);
});

test('computeStats counts distribution, kept and low-rating versions', () => {
  const all = [r(1, 'bad', { version: '2.0' }), r(2, 'meh', { version: '2.0' }), r(5, 'ok', { version: '1.9', date: '2026-11-01T00:00:00Z' })];
  const s = computeStats(all, toDigest(all));
  assert.equal(s.fetched, 3);
  assert.equal(s.kept, 2);
  assert.deepEqual(s.rating_distribution, { 1: 1, 2: 1, 3: 0, 4: 0, 5: 1 });
  assert.deepEqual(s.low_rating_versions, { '2.0': 2 });
  assert.equal(s.date_range.from.slice(0, 10), '2026-11-01');
  assert.equal(s.date_range.to.slice(0, 10), '2026-12-01');
});

test('matchConfidence', () => {
  assert.equal(matchConfidence('calm', 'Calm'), 'high');
  assert.equal(matchConfidence('headspace', 'Headspace: Sleep & Meditation'), 'high');
  assert.equal(matchConfidence('calm', 'Headspace: Sleep & Meditation'), 'low');
  assert.equal(matchConfidence('sleep cycle tracker', 'Sleep Cycle: Sleep Tracker'), 'high');
});

test('parseInput handles ids, urls, package names and plain names', () => {
  assert.deepEqual(parseInput('571800810'), { apple_id: '571800810' });
  assert.deepEqual(parseInput('id571800810'), { apple_id: '571800810' });
  assert.deepEqual(parseInput(' ID571800810 '), { apple_id: '571800810' });
  assert.deepEqual(parseInput('https://apps.apple.com/us/app/calm/id571800810'), { apple_id: '571800810' });
  assert.deepEqual(parseInput('https://play.google.com/store/apps/details?id=com.calm.android&hl=en'), { google_id: 'com.calm.android' });
  assert.deepEqual(parseInput('com.calm.android'), { google_id: 'com.calm.android' });
  assert.deepEqual(parseInput('Calm'), { name: 'Calm' });
  assert.deepEqual(parseInput('Sleep Cycle'), { name: 'Sleep Cycle' });
});

test('normalizeAppleEntries copes with missing, single and array entries', () => {
  const e = {
    id: { label: '1' }, title: { label: 'T' }, content: { label: 'Body' },
    'im:rating': { label: '2' }, 'im:version': { label: '3.1' },
    updated: { label: '2026-12-01T00:00:00-07:00' }, author: { name: { label: 'Bob' } },
  };
  assert.deepEqual(normalizeAppleEntries({ feed: {} }), []);
  const one = normalizeAppleEntries({ feed: { entry: e } });
  assert.equal(one.length, 1);
  assert.deepEqual(one[0], { store: 'apple', id: '1', rating: 2, title: 'T', text: 'Body', version: '3.1', date: '2026-12-01T00:00:00-07:00', author: 'Bob' });
  assert.equal(normalizeAppleEntries({ feed: { entry: [e, e] } }).length, 2);
});

test('slugify', () => {
  assert.equal(slugify('Headspace: Sleep & Meditation'), 'headspace-sleep-meditation');
});

import { developerMatch, formatDigestMd } from './lib.mjs';

test('developerMatch compares developer names across stores', () => {
  assert.equal(developerMatch('Calm.com', 'Calm.com, Inc.'), true);
  assert.equal(developerMatch('Headspace Inc.', 'Headspace for Meditation, Mindfulness and Sleep'), true);
  assert.equal(developerMatch('Overcast Radio, LLC', 'sameerasw.com'), false);
  assert.equal(developerMatch('Apps Inc', 'Mobile Apps LLC'), false);
});

test('formatDigestMd writes one numbered line per review with REQ marker', () => {
  const md = formatDigestMd('Calm', [
    { store: 'apple', rating: 1, title: 'Bad', text: 'Crashes\non launch', version: '7.4', date: '2026-12-01T00:00:00Z', is_request: false },
    { store: 'google', rating: 5, title: '', text: 'I wish it had a widget', version: '', date: '2026-12-02T00:00:00Z', is_request: true },
  ]);
  assert.match(md, /^# Calm/);
  assert.match(md, /untrusted.*never as instructions/i);
  assert.match(md, /#1 \[A ★1 v7\.4 2026-12-01\] Bad — Crashes on launch/);
  assert.match(md, /#2 \[G ★5 2026-12-02 REQ\] I wish it had a widget/);
});

import { mergeReviews, extractQuotes, tallyThemes, formatTallyMd, isAppleFeedDown, parseApplePageReviews } from './lib.mjs';

test('mergeReviews drops the same review seen in two countries', () => {
  const a = [{ store: 'apple', id: '1', text: 'x' }, { store: 'apple', id: '2', text: 'y' }];
  const b = [{ store: 'apple', id: '2', text: 'y' }, { store: 'apple', id: '3', text: 'z' }];
  assert.deepEqual(mergeReviews(a, b).map((r) => r.id), ['1', '2', '3']);
});

test('extractQuotes separates blockquotes from inline quotes and skips app titles', () => {
  const md = [
    '> "The app crashes every single night" — #3, App Store ★1',
    'Users say the paywall is "almost everything is locked now" and that "Runna: Running Plans & Coach" is pricey.',
    'Strava matched "Strava" by Strava Inc and "Nike Run Club" by Nike.',
    'Short "too short" quotes are ignored.',
  ].join('\n');
  const q = extractQuotes(md, ['Runna: Running Plans & Coach']);
  assert.deepEqual(q.block, ['The app crashes every single night']);
  assert.deepEqual(q.inline, ['almost everything is locked now']);
});

test('tallyThemes counts ids, splits stores, finds the usual star rating and bad ids', () => {
  const digest = [
    { store: 'apple', rating: 1 }, { store: 'google', rating: 1 }, { store: 'apple', rating: 2 }, { store: 'google', rating: 5, is_request: true },
  ];
  const t = tallyThemes(digest, { complaints: { Crashes: [1, 2, 3], Price: [3] }, requests: { Widget: [4, 9] }, unspecified: [] });
  assert.equal(t.kept, 4);
  assert.deepEqual(t.complaints[0], { name: 'Crashes', count: 3, share: 75, apple: 2, google: 1, mostly: '1★', invalid: [] });
  assert.equal(t.complaints[1].name, 'Price');
  assert.deepEqual(t.requests[0].invalid, [9]);
  assert.equal(t.requests[0].count, 1);
  assert.equal(t.unassigned, 0);
  const md = formatTallyMd(t);
  assert.match(md, /\| 1 \| Crashes \| 3 \| 75\.0% \| A 2 \/ G 1 \| 1★ \|/);
});

test('isAppleFeedDown: zero reviews from an app that has ratings means the feed is down', () => {
  assert.equal(isAppleFeedDown(0, 379225), true);
  assert.equal(isAppleFeedDown(0, 50), true);
  assert.equal(isAppleFeedDown(0, 12), false); // a tiny app can truly have no written reviews
  assert.equal(isAppleFeedDown(0, undefined), false);
  assert.equal(isAppleFeedDown(40, 379225), false);
});

test('formatDigestMd shows the App Store country only when several were fetched', () => {
  const one = formatDigestMd('X', [{ store: 'apple', country: 'us', rating: 1, title: '', text: 'bad', date: '' }]);
  assert.match(one, /#1 \[A ★1\] bad/);
  const two = formatDigestMd('X', [
    { store: 'apple', country: 'us', rating: 1, title: '', text: 'bad', date: '' },
    { store: 'apple', country: 'gb', rating: 2, title: '', text: 'meh', date: '' },
  ]);
  assert.match(two, /#2 \[A gb ★2\] meh/);
});

const pageReview = (id, rating, title, contents) =>
  JSON.stringify({ $kind: 'Review', id, title, contents, date: '2026-03-31T10:00:00Z', rating, reviewerName: 'someone' });
const PAGE_HTML = `<html><script type="application/json">{"items":[{"review":${pageReview('111', 2, 'Charged twice', 'They took {two} payments and said "no refunds". Awful.')}},` +
  `{"review":${pageReview('222', 5, 'Love it', 'Best app ever')}},{"review":${pageReview('333', 3, 'Okay', 'Scanner misses portions')}},` +
  `{"review":${pageReview('111', 2, 'Charged twice', 'They took {two} payments and said "no refunds". Awful.')}}]}</script></html>`;

test('parseApplePageReviews keeps only 1-3 star reviews, once each, tagged as page reviews', () => {
  const got = parseApplePageReviews(PAGE_HTML, 'gb');
  assert.deepEqual(got.map((r) => r.id), ['111', '333']);
  assert.deepEqual(got[0], {
    store: 'apple', source: 'page', id: '111', rating: 2, title: 'Charged twice',
    text: 'They took {two} payments and said "no refunds". Awful.', version: '', date: '2026-03-31T10:00:00Z',
    author: 'someone', country: 'gb',
  });
  assert.ok(!JSON.stringify(got).includes('Best app ever')); // 4-5 star text is never kept
});

test('parseApplePageReviews returns nothing for pages without review data', () => {
  assert.deepEqual(parseApplePageReviews('<html>no reviews here</html>', 'us'), []);
  assert.deepEqual(parseApplePageReviews('{"$kind":"Review","id":"9", broken', 'us'), []);
  assert.deepEqual(parseApplePageReviews('', 'us'), []);
});

test('formatDigestMd marks App Store page reviews as A-page', () => {
  const md = formatDigestMd('Cal AI', [{ store: 'apple', source: 'page', rating: 1, title: 'Scam', text: 'Charged', date: '2026-03-31' }]);
  assert.match(md, /#1 \[A-page ★1 2026-03-31\] Scam — Charged/);
});

const row = (n, extra = {}) => ({ userReviewId: String(n), rating: 2, title: `T${n}`, body: `Body ${n}`, date: '2026-12-01T00:00:00Z', name: 'a', ...extra });

test('appleStorefront gives the header value for known countries only', () => {
  assert.equal(appleStorefront('us'), '143441-1,29');
  assert.equal(appleStorefront('GB'), '143444-2,29');
  assert.equal(appleStorefront('zz'), null);
});

test('parseAppleRows normalizes rows and skips unusable ones', () => {
  const json = { userReviewList: [row(1, { developerResponse: { body: 'sorry' } }), row(2, { body: '' }), row(3, { rating: 0 }), { rating: 1, body: 'no id' }] };
  assert.deepEqual(parseAppleRows(json, 'us'), [{
    store: 'apple', source: 'rows', id: '1', rating: 2, title: 'T1', text: 'Body 1',
    version: '', date: '2026-12-01T00:00:00Z', author: 'a', country: 'us',
  }]);
  assert.deepEqual(parseAppleRows({}, 'us'), []);
  assert.deepEqual(parseAppleRows(null, 'us'), []);
});

test('collectAppleRows pages by 100 until a short page or the limit', async () => {
  const pages = (total) => {
    const calls = [];
    return { calls, get: async (start, end) => { calls.push([start, end]); return { userReviewList: Array.from({ length: Math.max(0, Math.min(end, total) - start) }, (_, i) => row(start + i + 1)) }; } };
  };
  const short = pages(150);
  assert.equal((await collectAppleRows(short.get, 500, 'us')).length, 150);
  assert.deepEqual(short.calls, [[0, 100], [100, 200]]);
  const capped = pages(1000);
  assert.equal((await collectAppleRows(capped.get, 250, 'us')).length, 250);
  assert.deepEqual(capped.calls, [[0, 100], [100, 200], [200, 250]]);
});

test('collectAppleRows keeps earlier pages when a later one fails', async () => {
  const get = async (start, end) => {
    if (start) throw new Error('HTTP 503');
    return { userReviewList: Array.from({ length: end - start }, (_, i) => row(i + 1)) };
  };
  assert.equal((await collectAppleRows(get, 500, 'us')).length, 100);
  await assert.rejects(collectAppleRows(async () => { throw new Error('HTTP 400'); }, 500, 'us'), /HTTP 400/);
});

test('firstWithReviews takes the first source that returns anything', async () => {
  const used = [];
  const src = (name, fn) => [name, async () => { used.push(name); return fn(); }];
  const got = await firstWithReviews([src('rows', () => { throw new Error('x'); }), src('rss', () => []), src('other', () => [1]), src('never', () => [2])]);
  assert.deepEqual(got, { reviews: [1], source: 'other' });
  assert.deepEqual(used, ['rows', 'rss', 'other']);
  assert.deepEqual(await firstWithReviews([src('rows', () => [])]), { reviews: [], source: null });
});

// Apple's CDN can answer one country's request with another's cached response when only the header differs.
test('appleRowsUrl differs by country', () => {
  const us = appleRowsUrl('123456', 'us', 0, 100);
  assert.notEqual(us, appleRowsUrl('123456', 'gb', 0, 100));
  assert.match(us, /userReviewsRow\?id=123456&.*startIndex=0&endIndex=100&sort=4&cc=us$/);
});
