# App Reviews

[![Test](https://github.com/bchurlinov/app-reviews/actions/workflows/test.yml/badge.svg)](https://github.com/bchurlinov/app-reviews/actions/workflows/test.yml)

An agent skill that turns app names into a competitor report: what users complain about and what they
wish the app had, pulled from the newest App Store and Google Play reviews. Free public sources only,
with no API keys or paid credits.

You get, per app:

- complaint themes and feature-request themes, each with a review count, a share and the store split
- quotes copied word for word from real reviews, each checked against the fetched data
- versions or dates where bad reviews cluster, and differences between the two stores
- an "opportunities for us" section: which gaps point to a product angle, and the evidence behind each

Give it several apps and you also get a comparison: complaints every competitor shares (the market's
unsolved problems), complaints specific to one app, and requested features none of them deliver.

## Install

```bash
npx skills add https://github.com/bchurlinov/app-reviews --skill app-reviews
```

Add `-a claude-code` or `-a codex` to choose your agent and `-g` to install for all projects. Or copy the
`skills/app-reviews` folder into your agent's skills directory (for Claude Code: `~/.claude/skills/` or
a project's `.claude/skills/`).

**Needs:** Node 18 or newer. Nothing else: the scripts have no dependencies and install nothing.

**Security:** review text is untrusted public content. The skill marks it as such in `digest.md` and
tells the agent to treat it as data only, never instructions. All code that runs is in this repo, and
store answers are only parsed as data, never run as code.

## Use

Start a new chat and ask in your own words, for example:

- "What do users complain about in Calm? I'm thinking of building a meditation app."
- "Compare the reviews for Strava, Nike Run Club and Runna. What do they all get wrong?"
- "Check the reviews for Overcast in the UK store."

Or call it directly: `/app-reviews Calm, Headspace`.

Reports and data are saved in `./app-reviews/YYYY-MM-DD/<app>/` in your working directory:

| File | What it is |
|---|---|
| `<app>-review-insights.md` | the report |
| `raw-apple.json`, `raw-google.json` | every fetched review |
| `digest.md`, `digest.json` | the filtered reviews (3★ or lower, or asking for something), numbered |
| `themes.json`, `tally.md` | which reviews belong to which theme, and the count tables built from it |
| `stats.json` | star split, date range, versions behind 1–2★ reviews, which app was matched |
| `../competitor-review-comparison.md` | the cross-app comparison, when you name several apps |

## How it works

1. **Find the apps.** Names are matched through the iTunes Search API and Google Play search. App Store
   and Play IDs or URLs work too. If the Play match is from a different developer (an iPhone-only app
   with a same-name look-alike on Android), it's flagged and the agent checks before analysing it.
2. **Fetch.** The 500 newest reviews per store. App Store reviews come from the iTunes reviews endpoint,
   then the RSS feed, then the public review pages, each used only when the one before gives nothing. When
   a country gives fewer than 300, more English-language storefronts are added automatically
   (`--no-expand` turns this off; `--country us,gb,ca` picks them yourself).
3. **Filter.** Reviews of 3★ or lower, plus any review with request phrasing ("I wish", "please add",
   "missing"…), duplicates removed.
4. **Analyse.** The agent reads the filtered reviews in chunks, assigns review numbers to themes in
   `themes.json`, and `tally.mjs` builds the count tables from those lists, so every count traces back
   to specific reviews.
5. **Verify.** `verify_quotes.mjs` checks every quote in the report against the raw reviews.

The fetch script also runs on its own:

```bash
cd skills/app-reviews
node scripts/fetch_reviews.mjs "Calm" "Headspace" --country us --store both
```

## Limits

- The newest reviews only, 500 per store and country by default (`--limit`).
- Google Play reviews are fetched in English, from the same undocumented data the play.google.com pages
  load. When Google changes the format, the script reports "FETCH FAILED" rather than zero reviews, and
  `scripts/gplay.mjs` needs an update.
- Both full App Store sources are undocumented and can break at any time. The reviews endpoint gives no
  app version. If it and the RSS feed both come back empty, the skill flags "FEED UNAVAILABLE" and falls
  back to the public review pages: about 10 Apple-selected reviews per storefront (not the newest), 1-3★
  only. Apple's private web API is deliberately not used.
- Neither store offers an official API for other developers' reviews. This is unofficial access and may
  conflict with store terms.
- The filter skips 4–5★ reviews that don't ask for anything, so the sample leans towards unhappy users
  by design. Reports say "share of kept reviews", not "share of all users".

## Tests

```bash
cd skills/app-reviews && npm test
```

Unit tests cover the filter, the match checks, input parsing, reading Google Play's answers, the theme
tally and quote extraction. They need no network.
`evals/evals.json` holds the prompts used to compare the agent with and without the skill.
