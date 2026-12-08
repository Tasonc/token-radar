# Token Radar — Token Launch Radar

A dark, radar-themed dashboard that scores pre-token DeFi protocols by implied value. It reads a DefiLlama-style snapshot, ranks protocols that record no token in the snapshot off live-token comparables in their own category, and emits a scored board plus a self-contained dashboard. Built for the make.fun "token launch radar" bounty (token-radar-01). View the bounty page: https://make.fun/bounty/token-radar-01.

## How to run locally

Requires Node 22. Standard library only — no build step, no install.

```sh
MAKEFUN_OUTPUT_DIR=out node main.ts --input path/to/snapshot.json
```

- `--input` can be a snapshot file or a directory containing `snapshot.json` (defaults to `/input/snapshot.json`).
- `--output` sets the output dir, or use `MAKEFUN_OUTPUT_DIR` (defaults to `/output`).
- The program writes `board.json`, `data.js`, copies `dashboard/` and `screenshots/`, then writes `dossier.json` last via the vendored `buildDossier`. It self-validates the board (row count 100-4000, unique ranks/slugs, monotonic non-increasing implied value, watchlist coverage, 5–6 farm steps of 40–400 chars each) and exits non-zero with a clear message on failure.

Open `out/dashboard/index.html` in a browser — it loads `out/data.js` and needs no network.

[![make.fun](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Tasonc/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard)
[![reward](https://make.fun/badge/token-radar-01/Tasonc/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

## Model summary

Universe: protocols that record no token in the snapshot (`gecko_id` and `symbol` both null). Rank the top ~240 by implied value, guaranteeing all 40 watchlist protocols are included even if some fall below the cut.

Implied value = TVL × category multiple × momentum × seasoning × breadth:

- **Category multiple**: median mcap/tvL of token-bearing protocols in the same category (TVL ≥ $20M), shrunk toward the global median by sample size (weight n/(n+4)), capped to [0.02, 2.5]. Categories with no comps use the global median. Value is priced off live-token comparables per category — the core insight.
- **Momentum**: from `change_7d`, clamped to [−25, +25]%, factor 1 + change/200. Null change → 1.0 with a data-quality flag.
- **Seasoning**: months since `listed_at` vs snapshot `as_of`, rising smoothly from 0.80 brand-new to 1.15 at 24+ months (sqrt curve); null `listed_at` → 0.95.
- **Breadth**: 1 + 0.02 per extra chain, capped at 1.12.

Each protocol also gets a confidence tier (high/medium/low), a 0–100 farmability score (retail-facing categories score high; institutional ones low, plus a smaller-TVL dilution bonus and momentum), the implied multiple used, comp count, a one-line thesis, and a 5–6 step concrete farm plan. Token protocols are computed separately as the already-launched comparable-pricing evidence; the board itself holds only pre-token protocols and never claims a protocol has no token.

Implied value is this board's model claim, not a prediction or financial advice.
