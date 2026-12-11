#!/usr/bin/env node
// Check that every quote in a report appears verbatim in the fetched reviews.
// Checks blockquote lines (> "words" — #12, App Store ★1) and inline quotes of 4+ words in prose.
// Fragments joined with "..." or "…" are checked separately. App titles from stats.json are skipped.
// Usage: node verify_quotes.mjs <report.md> <app-folder> [<app-folder> ...]
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractQuotes } from './lib.mjs';

const [report, ...dirs] = process.argv.slice(2);
if (!report || !dirs.length) {
  console.error('Usage: node verify_quotes.mjs <report.md> <app-folder> [<app-folder> ...]');
  process.exit(2);
}

const norm = (s) => s.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();

let corpus = '';
const titles = [];
for (const d of dirs) {
  for (const f of ['raw-apple.json', 'raw-google.json']) {
    try {
      const rows = JSON.parse(await fs.readFile(path.join(d, f), 'utf8'));
      // Both the raw form and the digest.md form ("title — text") count as a match.
      corpus += rows.map((r) => `${r.title || ''}\n${r.text || ''}\n${[r.title, r.text].filter(Boolean).join(' — ')}`).join('\n') + '\n';
    } catch { /* store missing */ }
  }
  try {
    const s = JSON.parse(await fs.readFile(path.join(d, 'stats.json'), 'utf8'));
    for (const st of Object.values(s.stores || {})) if (st.title) titles.push(st.title);
    if (s.app) titles.push(s.app);
  } catch { /* no stats */ }
}
corpus = norm(corpus);

const { block, inline } = extractQuotes(await fs.readFile(report, 'utf8'), titles);
const check = (q) => re(q).filter((f) => !corpus.includes(f));
function re(q) {
  return q.split(/\.\.\.|…/).map((s) => norm(s.replace(/^\[|\]$/g, ''))).filter((s) => s.length >= 8);
}

let bad = 0;
for (const [kind, list] of [['blockquote', block], ['inline', inline]]) {
  for (const q of list) {
    const missing = check(q);
    if (missing.length) {
      bad++;
      console.log(`NOT FOUND (${kind}): "${q.slice(0, 120)}"\n   missing fragment: "${missing[0]}"`);
    }
  }
}
const total = block.length + inline.length;
console.log(`${total - bad}/${total} quotes verified in ${path.basename(report)} (${block.length} blockquote, ${inline.length} inline)`);
if (bad) console.log('Fix each: copy the exact words from digest.md, or drop the quote marks if it is a paraphrase.');
process.exit(bad ? 1 : 0);
