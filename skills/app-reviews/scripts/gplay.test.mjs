import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appPageUrl, searchUrl, reviewsRequest, parseAppPage, parseSearchPage, parseReviewsPage, collectGoogleReviews,
} from './gplay.mjs';

// Build Google's deeply nested arrays from { 'index.index': value } so each fixture states where a value sits.
function nested(fields) {
  const root = [];
  for (const [where, value] of Object.entries(fields)) {
    const keys = where.split('.').map(Number);
    let node = root;
    for (const k of keys.slice(0, -1)) node = node[k] ??= [];
    node[keys.at(-1)] = value;
  }
  return root;
}

// A store page the way Google sends it: several data blocks, each in its own script tag.
const page = (blocks) => '<!doctype html><html><body>' + Object.entries(blocks).map(([key, data]) =>
  `<script class="${key}" nonce="n">AF_initDataCallback({key: '${key}', hash: '7', data:${JSON.stringify(data).replace(/</g, '\\u003c')}, sideChannel: {}});</script>`).join('') + '</body></html>';

const listItem = (id, title, developer, rating) => nested({ '0.0.0': id, '0.3': title, '0.14': developer, '0.4.1': rating });
const card = (id, title, developer, rating) => nested({ '16.3.12.0.0': id, '16.2.0.0': title, '16.2.68.0': developer, '16.2.51.0.1': rating });
const searchPage = (sections) => page({ 'ds:1': [1], 'ds:4': nested({ '0.1': sections }) });

const row = (id, rating, text, { version = '6.1', secs = 1765000000, nanos = 123456789, author = 'Ana', thumbs = 2 } = {}) =>
  nested({ 0: id, '1.0': author, 2: rating, 4: text, 5: [secs, nanos], 6: thumbs, 10: version });
const reviewsAnswer = (payload) => `)]}'\n\n${JSON.stringify([['wrb.fr', 'oCPfdb', payload === null ? null : JSON.stringify(payload), null, null, null, 'generic'], ['di', 64]])}`;
const rowsAnswer = (rows, token) => reviewsAnswer([rows, token ? [null, token] : null]);

// ---------- requests ----------
test('store URLs escape the app name and carry the country', () => {
  assert.equal(new URL(searchUrl('Runna & co', 'gb')).searchParams.get('q'), 'Runna & co');
  assert.equal(new URL(searchUrl('Runna & co', 'gb')).searchParams.get('gl'), 'gb');
  assert.equal(new URL(appPageUrl('com.calm.android', 'de')).searchParams.get('id'), 'com.calm.android');
  assert.equal(new URL(appPageUrl('com.calm.android', 'de')).searchParams.get('gl'), 'de');
});

test('reviewsRequest asks for the newest reviews and passes the page token on', () => {
  const inner = (req) => JSON.parse(JSON.parse(new URLSearchParams(req.body.toString()).get('f.req'))[0][0][1]);
  const first = inner(reviewsRequest('com.calm.android', 'us', null));
  assert.deepEqual(first[2], ['com.calm.android', 7]);
  assert.equal(first[1][1], 2); // 2 = newest first
  assert.deepEqual(first[1][2], [150]);
  assert.deepEqual(inner(reviewsRequest('com.calm.android', 'us', 'TOKEN'))[1][2], [150, null, 'TOKEN']);
  assert.equal(new URL(reviewsRequest('com.calm.android', 'gb', null).url).searchParams.get('gl'), 'gb');
});

// ---------- app page ----------
test('parseAppPage reads title, developer and ratings', () => {
  const html = page({ 'ds:4': ['other'], 'ds:5': nested({ '1.2.0.0': 'Calm', '1.2.68.0': 'Calm.com, Inc.', '1.2.51.0.1': 4.47, '1.2.51.2.1': 618179 }) });
  assert.deepEqual(parseAppPage(html), { title: 'Calm', developer: 'Calm.com, Inc.', rating_count: 618179, rating: 4.47 });
});

test('parseAppPage survives store text that looks like the end of a data block', () => {
  const html = page({ 'ds:5': nested({ '1.2.0.0': 'Odd, sideChannel: {}});</script> name', '1.2.68.0': 'Dev' }) });
  assert.equal(parseAppPage(html).title, 'Odd, sideChannel: {}});</script> name');
});

test('parseAppPage never runs code found in the page', () => {
  globalThis.pwned = false;
  const html = page({ 'ds:5': nested({ '1.2.0.0': 'Calm' }) })
    + "<script>; var AF_dataServiceRequests = {'ds:0' : {id:(globalThis.pwned = true),request:[]}}; var AF_initDataChunkQueue = [];</script>";
  parseAppPage(html);
  assert.equal(globalThis.pwned, false);
  delete globalThis.pwned;
});

test('parseAppPage throws when the page has no readable app, instead of returning blanks', () => {
  assert.throws(() => parseAppPage('<html>Before you continue to Google</html>'), /unexpected google play/i);
  assert.throws(() => parseAppPage(page({ 'ds:5': nested({ '1.3': 'moved' }) })), /unexpected google play/i);
});

// ---------- search ----------
test('parseSearchPage puts the featured exact match before the list', () => {
  const html = searchPage([
    nested({ 23: card('com.calm.android', 'Calm', 'Calm.com, Inc.', 4.4) }),
    nested({ '22.0': [listItem('com.other', 'Other', 'Other Ltd', 4.1)] }),
  ]);
  assert.deepEqual(parseSearchPage(html), [
    { id: 'com.calm.android', title: 'Calm', developer: 'Calm.com, Inc.', rating: 4.4 },
    { id: 'com.other', title: 'Other', developer: 'Other Ltd', rating: 4.1 },
  ]);
});

test('parseSearchPage does not repeat a featured app that is also in the list', () => {
  const html = searchPage([
    nested({ 23: card('com.a', 'A', 'Dev', 4) }),
    nested({ '22.0': [listItem('com.b', 'B', 'Dev', 4), listItem('com.a', 'A', 'Dev', 4)] }),
  ]);
  assert.deepEqual(parseSearchPage(html).map((a) => a.id), ['com.b', 'com.a']);
});

test('parseSearchPage gives an empty list for a search with no results', () => {
  assert.deepEqual(parseSearchPage(searchPage([[null, 'No results found']])), []);
});

test('parseSearchPage throws when the page layout is not recognised', () => {
  assert.throws(() => parseSearchPage('<html>blocked</html>'), /unexpected google play/i);
  assert.throws(() => parseSearchPage(page({ 'ds:4': ['moved'] })), /unexpected google play/i);
  assert.throws(() => parseSearchPage(searchPage([nested({ '22.0': [['moved'], ['moved']] })])), /unexpected google play/i);
});

// ---------- reviews ----------
test('parseReviewsPage maps a review and the next page token', () => {
  const { reviews, token } = parseReviewsPage(rowsAnswer([row('r1', 2, 'Charged <b>twice</b> & no refund')], 'NEXT'));
  assert.equal(token, 'NEXT');
  assert.deepEqual(reviews, [{
    store: 'google', id: 'r1', rating: 2, title: '', text: 'Charged <b>twice</b> & no refund', version: '6.1',
    date: '2025-12-06T05:46:40.123Z', author: 'Ana', thumbs_up: 2,
  }]);
});

test('parseReviewsPage copes with a review that has no version, text or date fraction', () => {
  const { reviews, token } = parseReviewsPage(rowsAnswer([
    row('r1', 1, null, { version: null, nanos: null, thumbs: null }), row('r2', 5, 'ok'),
  ]));
  assert.equal(token, null);
  assert.equal(reviews[0].text, '');
  assert.equal(reviews[0].version, '');
  assert.equal(reviews[0].date, '2025-12-06T05:46:40.000Z');
  assert.equal(reviews[0].thumbs_up, 0);
});

test('parseReviewsPage keeps the leading zero of the date fraction', () => {
  const { reviews } = parseReviewsPage(rowsAnswer([row('r1', 1, 'x', { nanos: 85000000 })]));
  assert.equal(reviews[0].date, '2025-12-06T05:46:40.085Z');
});

test('parseReviewsPage gives an empty page for an app without reviews', () => {
  assert.deepEqual(parseReviewsPage(reviewsAnswer([null, null, [[null, [[1800], null, [72000]]]]])), { reviews: [], token: null });
});

test('parseReviewsPage throws when Google refuses or changes the format', () => {
  assert.throws(() => parseReviewsPage(reviewsAnswer(null)), /unexpected google play/i); // refused request
  assert.throws(() => parseReviewsPage('<html>Sorry...</html>'), /unexpected google play/i);
  assert.throws(() => parseReviewsPage(rowsAnswer([['r1', 'moved'], ['r2', 'moved']])), /unexpected google play/i);
  const noText = Array.from({ length: 10 }, (_, i) => row(`r${i}`, 3, null));
  assert.throws(() => parseReviewsPage(rowsAnswer(noText)), /unexpected google play/i); // text moved elsewhere
});

// ---------- paging ----------
const pages = (...list) => async (token) => list[token ? Number(token) : 0];
const rv = (id) => ({ id, text: id });

test('collectGoogleReviews follows tokens, drops repeats and stops at the limit', async () => {
  const getPage = pages({ reviews: [rv('a'), rv('b')], token: '1' }, { reviews: [rv('b'), rv('c')], token: '2' }, { reviews: [rv('d'), rv('e')], token: '3' });
  const { reviews, error } = await collectGoogleReviews(getPage, 4);
  assert.deepEqual(reviews.map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.equal(error, null);
});

test('collectGoogleReviews stops when Google has no further page', async () => {
  const { reviews } = await collectGoogleReviews(pages({ reviews: [rv('a')], token: null }), 500);
  assert.deepEqual(reviews.map((r) => r.id), ['a']);
});

test('collectGoogleReviews stops when a page brings nothing new, even with a token', async () => {
  let calls = 0;
  const { reviews } = await collectGoogleReviews(async () => { calls++; return { reviews: [rv('a')], token: 'same' }; }, 500);
  assert.equal(reviews.length, 1);
  assert.equal(calls, 2);
});

test('collectGoogleReviews keeps what it read when a later page fails, and reports the error', async () => {
  const { reviews, error } = await collectGoogleReviews(async (token) => {
    if (token) throw new Error('HTTP 429');
    return { reviews: [rv('a')], token: '1' };
  }, 500);
  assert.equal(reviews.length, 1);
  assert.match(error, /429/);
});

test('collectGoogleReviews throws when the first page fails', async () => {
  await assert.rejects(collectGoogleReviews(async () => { throw new Error('HTTP 500'); }, 500), /500/);
});

// ---------- the fetch script, with Google's answers replaced by fixtures ----------
const here = path.dirname(fileURLToPath(import.meta.url));

async function runFetch(app, answers) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-reviews-test-'));
  const stub = path.join(dir, 'stub.mjs');
  await fs.writeFile(stub, `const answers = ${JSON.stringify(answers)};
    globalThis.fetch = async (url) => {
      const hit = Object.entries(answers).find(([part]) => String(url).includes(part));
      if (!hit) throw new Error('unexpected request ' + url);
      // A list is used up one answer per request; its last answer repeats.
      const answer = Array.isArray(hit[1]) ? (hit[1].length > 1 ? hit[1].shift() : hit[1][0]) : hit[1];
      return new Response(answer.body, { status: answer.status ?? 200 });
    };`);
  try {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', stub, path.join(here, 'fetch_reviews.mjs'), app, '--store', 'google', '--out', path.join(dir, 'out')]);
    const [day] = await fs.readdir(path.join(dir, 'out'));
    const [slug] = await fs.readdir(path.join(dir, 'out', day));
    const read = async (f) => JSON.parse(await fs.readFile(path.join(dir, 'out', day, slug, f), 'utf8'));
    return { stdout, google: await read('raw-google.json'), stats: await read('stats.json') };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('fetch script: a searched app ends up in raw-google.json with its match details', async () => {
  const { google, stats } = await runFetch('Calm', {
    '/store/search': { body: searchPage([nested({ 23: card('com.calm.android', 'Calm', 'Calm.com, Inc.', 4.4) }), nested({ '22.0': [listItem('com.x', 'X', 'X Ltd', 3)] })]) },
    batchexecute: { body: rowsAnswer([row('r1', 1, 'Crashes daily')]) },
  });
  assert.deepEqual(google.map((r) => r.text), ['Crashes daily']);
  assert.equal(stats.stores.google.id, 'com.calm.android');
  assert.deepEqual(stats.stores.google.alternatives, ['X (X Ltd) com.x']);
});

test('fetch script: reviews cut short by an error are kept and the summary says so', async () => {
  const { google, stats, stdout } = await runFetch('com.calm.android', {
    '/store/apps/details': { body: page({ 'ds:5': nested({ '1.2.0.0': 'Calm', '1.2.68.0': 'Calm.com, Inc.' }) }) },
    batchexecute: [{ body: rowsAnswer([row('r1', 1, 'Crashes daily')], 'NEXT') }, { status: 429, body: 'slow down' }],
  });
  assert.equal(google.length, 1);
  assert.match(stats.stores.google.note, /stopped early after 1 reviews: .*429/);
  assert.match(stdout, /stopped early/);
});

test('fetch script: a missing app is NOT FOUND', async () => {
  const { stdout } = await runFetch('com.not.real', { '/store/apps/details': { status: 404, body: 'not found' } });
  assert.match(stdout, /google: NOT FOUND/);
});

test('fetch script: an unreadable Google answer is FETCH FAILED, not NOT FOUND', async () => {
  const { stdout } = await runFetch('com.calm.android', { '/store/apps/details': { body: '<html>new layout</html>' } });
  assert.match(stdout, /google: FETCH FAILED/);
  assert.doesNotMatch(stdout, /NOT FOUND/);
});
