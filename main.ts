// main.ts — token launch radar entry for the make.fun token-radar-01 bounty.
//
// Node 22, standard library only, deterministic (no Date.now / Math.random in any
// output). Reads a snapshot, runs the model in lib/model.ts, self-validates the
// board, then writes board.json, data.js, copies dashboard/ and screenshots/, and
// writes dossier.json last via the vendored buildDossier.
//
//   node main.ts --input <snapshot.json|dir> --output <dir>
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input path/to/snapshot.json
//
// Run:  MAKEFUN_OUTPUT_DIR=out node main.ts --input ../token-radar-01/token-radar-01-kit/input/snapshot.json

import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync, statSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { buildDossier } from "./vendor/makefun-board.ts";
import { computeModel, selectBoard, type Snapshot, type RowModel } from "./lib/model.ts";

// ----------------------------------------------------------------- args / paths

interface Args {
  input: string;
  output: string;
}

function parseArgs(argv: string[]): Args {
  let input = "/input/snapshot.json";
  let output = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") input = argv[++i];
    else if (a === "--output") output = argv[++i];
    else if (a.startsWith("--input=")) input = a.slice("--input=".length);
    else if (a.startsWith("--output=")) output = a.slice("--output=".length);
    else if (a === "--help" || a === "-h") {
      process.stdout.write("usage: node main.ts --input <snapshot.json|dir> --output <dir>\n");
      process.exit(0);
    }
  }
  return { input, output };
}

// A directory input means "look for snapshot.json inside it"; a file input is used as-is.
function resolveInputPath(input: string): string {
  const p = resolve(input);
  if (existsSync(p) && statSync(p).isDirectory()) return join(p, "snapshot.json");
  return p;
}

function readSnapshot(path: string): Snapshot {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    fail(`could not read snapshot at ${path}: ${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text as string);
  } catch (err) {
    fail(`snapshot at ${path} is not valid JSON: ${(err as Error).message}`);
  }
  const s = data as Snapshot;
  if (!s || !Array.isArray(s.protocols) || !Array.isArray(s.watchlist) || typeof s.as_of !== "string") {
    fail(`snapshot at ${path} is missing required fields (as_of, protocols, watchlist)`);
  }
  return s;
}

function fail(msg: string): never {
  process.stderr.write(`token-radar: ${msg}\n`);
  process.exit(1);
}

// ----------------------------------------------------------------- validation

interface ValidRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
}

function validateBoard(rows: ValidRow[], snapshot: Snapshot, watchlist: string[]): void {
  const errors: string[] = [];
  const N = rows.length;
  if (N < 100 || N > 260) errors.push(`row count ${N} is outside [100, 260]`);

  const snapshotSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seenSlug = new Set<string>();
  const seenRank = new Set<number>();
  let allEqual = true;
  let prev = Infinity;

  rows.forEach((r, i) => {
    if (!snapshotSlugs.has(r.slug)) errors.push(`row ${i}: slug "${r.slug}" is not from the snapshot`);
    if (seenSlug.has(r.slug)) errors.push(`row ${i}: duplicate slug "${r.slug}"`);
    seenSlug.add(r.slug);

    const rank = i + 1;
    if (r.rank !== rank) errors.push(`row ${i}: rank ${r.rank} expected ${rank}`);
    if (seenRank.has(r.rank)) errors.push(`row ${i}: duplicate rank ${r.rank}`);
    seenRank.add(r.rank);

    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0)
      errors.push(`row ${i} (${r.slug}): implied_value_usd must be a positive integer, got ${r.implied_value_usd}`);
    if (r.implied_value_usd > prev) errors.push(`row ${i} (${r.slug}): implied_value_usd ${r.implied_value_usd} increases above rank ${rank - 1}`);
    if (r.implied_value_usd !== prev) allEqual = false;
    prev = r.implied_value_usd;

    if (!Array.isArray(r.farm_steps) || r.farm_steps.length < 5 || r.farm_steps.length > 6)
      errors.push(`row ${i} (${r.slug}): farm_steps must have 5-6 entries, got ${r.farm_steps?.length}`);
    else
      r.farm_steps.forEach((s, j) => {
        if (typeof s !== "string" || s.length < 40 || s.length > 400)
          errors.push(`row ${i} (${r.slug}) step ${j + 1}: length ${s?.length} outside [40, 400]`);
      });
  });

  if (allEqual && N > 0) errors.push("all implied_value_usd are equal");

  for (const w of watchlist) {
    if (!seenSlug.has(w)) errors.push(`watchlist slug "${w}" is missing from the board`);
  }

  if (errors.length > 0) {
    fail("board failed self-validation:\n  - " + errors.slice(0, 40).join("\n  - ") + (errors.length > 40 ? `\n  - ...and ${errors.length - 40} more` : ""));
  }
}

// ----------------------------------------------------------------- writers

function minimalRow(r: RowModel): ValidRow {
  return { slug: r.slug, name: r.name, rank: r.rank, implied_value_usd: r.implied_value_usd, farm_steps: r.farm_steps };
}

function moneyShort(usd: number): string {
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(0)}k`;
  return `$${Math.round(usd)}`;
}

// The full dashboard dataset, assigned to a global in data.js.
function buildDataset(model: ReturnType<typeof computeModel>, rows: RowModel[], snapshot: Snapshot) {
  const category_multiples = model.comparables.map((c) => ({
    category: c.category,
    comp_count: c.comp_count,
    median_ratio: round(c.median_ratio, 4),
    shrunk_multiple: round(c.shrunk_multiple, 4),
  }));
  return {
    as_of: model.as_of,
    source: model.source,
    floor_usd: model.floor_usd,
    counts: { ...model.counts, ranked: rows.length, watchlist_covered: rows.filter((r) => r.watchlist).length },
    global_median_ratio: round(model.global_median_ratio, 4),
    methodology: {
      formula: "implied_value = TVL x category_multiple x momentum x seasoning x breadth x addressable_share",
      summary:
        "Each pre-token protocol is priced off the median mcap/tvL of live-token protocols in the same category (TVL >= $20M), " +
        "shrunk toward the global median by sample size (weight n/(n+4)), capped to [0.02, 2.5]. " +
        "Momentum clamps 7d change to [-25, +25]% (factor 1 + change/200). " +
        "Seasoning rises from 0.8 brand-new to 1.15 at 24+ months (sqrt curve). " +
        "Breadth adds 0.02 per extra chain, capped at 1.12. " +
        "Addressable TVL share discounts custodians/curators who manage third-party capital: " +
        "Risk Curators 0.35, Onchain Capital Allocator 0.5, RWA 0.6, all others 1.0. " +
        "The board lists only protocols that record no token in the snapshot; token protocols are shown separately as comparables.",
      factors: [
        { key: "multiple", label: "Category multiple", note: "median mcap/tvL of token comps, shrunk n/(n+4), capped [0.02, 2.5]" },
        { key: "momentum", label: "Momentum", note: "1 + clamp(change_7d,-25,25)/200; null -> 1.0" },
        { key: "seasoning", label: "Seasoning", note: "0.8 -> 1.15 over 24 months (sqrt); null -> 0.95" },
        { key: "breadth", label: "Breadth", note: "1 + 0.02 per extra chain, capped 1.12" },
      ],
      category_multiples,
    },
    comparables: model.comparables,
    rows,
  };
}

function round(x: number, dp: number): number {
  if (!Number.isFinite(x)) return x;
  const f = Math.pow(10, dp);
  return Math.round(x * f) / f;
}

// Deterministic JSON: stable because we construct objects in fixed key order.
function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeDataJs(path: string, dataset: unknown): void {
  const body = JSON.stringify(dataset, null, 2);
  // A plain top-level var becomes a window property in the browser; no network, no imports.
  const js = `// token-radar dashboard data — generated by main.ts from the snapshot. Do not edit by hand.
var TOKEN_RADAR_DATA = ${body};
if (typeof window !== "undefined") window.TOKEN_RADAR_DATA = TOKEN_RADAR_DATA;
`;
  writeFileSync(path, js, "utf8");
}

// ----------------------------------------------------------------- main

function main(): void {
  const { input, output } = parseArgs(process.argv.slice(2));
  const inputPath = resolveInputPath(input);
  const outDir = resolve(output);

  const snapshot = readSnapshot(inputPath);
  const model = computeModel(snapshot);
  const rows = selectBoard(model.ranked, snapshot.watchlist);
  // assign final ranks 1..N (selectBoard already sorted)
  rows.forEach((r, i) => (r.rank = i + 1));

  validateBoard(rows.map(minimalRow), snapshot, snapshot.watchlist);

  mkdirSync(outDir, { recursive: true });

  // 1) board.json — the scored artifact, minimal row shape.
  writeJson(join(outDir, "board.json"), { rows: rows.map(minimalRow) });

  // 2) data.js — full dashboard dataset on a global.
  writeDataJs(join(outDir, "data.js"), buildDataset(model, rows, snapshot));

  // 3) copy dashboard/ and screenshots/ into the output dir (buildDossier reads them there).
  const here = dirname(new URL(import.meta.url).pathname);
  const dashSrc = join(here, "dashboard");
  const shotSrc = join(here, "screenshots");
  const dashDst = join(outDir, "dashboard");
  const shotDst = join(outDir, "screenshots");
  cpSync(dashSrc, dashDst, { recursive: true });
  cpSync(shotSrc, shotDst, { recursive: true });

  // 4) dossier.json — written last, from the output directory itself.
  let dossier: Uint8Array;
  try {
    dossier = buildDossier(outDir, { text_max_bytes: 65536 });
  } catch (err) {
    fail(`buildDossier failed: ${(err as Error).message}`);
  }
  writeFileSync(join(outDir, "dossier.json"), dossier);

  // summary
  const top = rows[0];
  const wl = rows.filter((r) => r.watchlist).length;
  process.stdout.write(
    `token-radar: ${rows.length} rows, ${wl}/${snapshot.watchlist.length} watchlist covered, ` +
      `top ${top.name} ${moneyShort(top.implied_value_float)} (${top.implied_multiple.toFixed(3)}x), ` +
      `dossier ${dossier.length} bytes -> ${outDir}\n`,
  );
}

main();
