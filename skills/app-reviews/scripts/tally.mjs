#!/usr/bin/env node
// Turn a themes file (review #N lists) into the report's count tables.
// themes.json, written by Claude in the app folder:
//   { "complaints": { "Charged after cancelling": [12, 40, 41] },
//     "requests":   { "Offline downloads": [7, 88] },
//     "unspecified": [3, 9] }
// Usage: node tally.mjs <app-folder> [themes.json]
// Prints Markdown tables (count, share of kept, store split, usual star rating) and writes tally.md.
import fs from 'node:fs/promises';
import path from 'node:path';
import { tallyThemes, formatTallyMd } from './lib.mjs';

const [dir, themesArg] = process.argv.slice(2);
if (!dir) {
  console.error('Usage: node tally.mjs <app-folder> [themes.json]');
  process.exit(2);
}
const digest = JSON.parse(await fs.readFile(path.join(dir, 'digest.json'), 'utf8'));
const themes = JSON.parse(await fs.readFile(themesArg || path.join(dir, 'themes.json'), 'utf8'));
const t = tallyThemes(digest, themes);
const md = formatTallyMd(t);
await fs.writeFile(path.join(dir, 'tally.md'), md);
console.log(md);
