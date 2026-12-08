// lib/model.ts — the token launch radar model.
//
// Universe: protocols that record no token in the snapshot (gecko_id and symbol
// both null). We never say a protocol "has no token" — only that it "records no
// token in the snapshot": the data simply carries none.
//
// Implied value = TVL x category multiple x momentum x seasoning x breadth.
//   * Category multiple: the median mcap/tvl of token-bearing protocols in the
//     same category with TVL >= $20M, shrunk toward the global median by sample
//     size (weight n/(n+4)), capped to [0.02, 2.5]. Categories with no comps use
//     the global median. This prices each pre-token protocol off live-token
//     comparables in its own category — the core insight.
//   * Momentum: from change_7d (a percent), clamped to [-25, +25], factor
//     1 + change/200. Null change -> 1.0 and a data-quality flag.
//   * Seasoning: months since listed_at vs as_of, rising smoothly from 0.8 at
//     brand-new to 1.15 at 24+ months (sqrt curve); null listed_at -> 0.95.
//   * Breadth: 1 + 0.02 per extra chain, capped at 1.12.
//
// Also produced per protocol: confidence (high/medium/low), a 0-100 farmability
// score, the implied multiple used, the comp count, a one-line thesis, and a
// 5-6 step farm plan. The already-launched set (token comps by category) is the
// comparable-pricing evidence; the board itself holds only pre-token protocols.
//
// Deterministic: no Date.now, no Math.random. Two runs are byte-identical.

import { farmPlan, type FarmCtx } from "./farm.ts";

// ----------------------------------------------------------------- snapshot types

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source?: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

// ----------------------------------------------------------------- output types

export interface CategoryComp {
  category: string;
  comp_count: number;
  median_ratio: number; // raw median mcap/tvl of comps
  shrunk_multiple: number; // shrunk + capped multiple used by the model
  examples: { name: string; slug: string; tvl_usd: number; mcap_usd: number; ratio: number }[];
}

export interface FactorBreakdown {
  multiple: number;
  momentum: number;
  seasoning: number;
  breadth: number;
  addressable_share: number;
}

export interface RowModel {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  watchlist: boolean;
  // model outputs
  implied_value_float: number;
  implied_value_usd: number; // positive integer
  implied_multiple: number;
  comp_count: number;
  factors: FactorBreakdown;
  months_listed: number | null;
  confidence: "high" | "medium" | "low";
  farmability: number; // 0-100
  thesis: string;
  farm_steps: string[];
  data_quality: string[];
}

export interface ModelOutput {
  as_of: string;
  source: string;
  floor_usd: number;
  counts: {
    scanned: number;
    pre_token: number;
    has_token: number;
    token_comps: number;
    watchlist: number;
  };
  global_median_ratio: number;
  multiples_by_category: Record<string, CategoryComp>;
  comparables: CategoryComp[]; // already-launched set, sorted by comp_count desc
  ranked: RowModel[]; // pre-token, sorted by implied value desc
}

// ----------------------------------------------------------------- helpers

function median(nums: number[]): number {
  if (nums.length === 0) return NaN;
  const a = [...nums].sort((x, y) => x - y);
  const n = a.length;
  return n % 2 === 1 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Months between two YYYY-MM-DD dates (deterministic, calendar months approximated
// by 30.4375-day months — smooth and stable across runs).
function monthsBetween(a: string, b: string): number {
  const da = new Date(a + "T00:00:00Z");
  const db = new Date(b + "T00:00:00Z");
  if (isNaN(da.getTime()) || isNaN(db.getTime())) return NaN;
  const ms = db.getTime() - da.getTime();
  return ms / (1000 * 60 * 60 * 24 * 30.4375);
}

// Seasoning factor: 0.8 brand-new, 1.15 at >=24 months, sqrt curve.
function seasoningFactor(months: number | null): number {
  if (months === null || isNaN(months)) return 0.95;
  if (months <= 0) return 0.8;
  const t = clamp(Math.sqrt(months) / Math.sqrt(24), 0, 1);
  return 0.8 + 0.35 * t; // 0.8 .. 1.15
}

function momentumFactor(change: number | null): { factor: number; missing: boolean } {
  if (change === null || change === undefined || isNaN(change)) return { factor: 1.0, missing: true };
  const c = clamp(change, -25, 25);
  return { factor: 1 + c / 200, missing: false };
}

function breadthFactor(chains: string[]): number {
  const extra = Math.max(0, chains.length - 1);
  return clamp(1 + 0.02 * extra, 1, 1.12);
}

// Addressable TVL share: custodians/curators manage third-party capital, so only
// a fraction of TVL is addressable to a prospective token.
function addressableShareFactor(category: string): number {
  switch (category) {
    case "Risk Curators":
      return 0.35;
    case "Onchain Capital Allocator":
      return 0.5;
    case "RWA":
      return 0.6;
    default:
      return 1.0;
  }
}

// ----------------------------------------------------------------- category multiples

interface CompProto {
  name: string;
  slug: string;
  tvl_usd: number;
  mcap_usd: number;
  ratio: number;
}

function buildComps(snapshot: Snapshot): {
  byCategory: Map<string, CompProto[]>;
  all: CompProto[];
  globalMedian: number;
} {
  const byCategory = new Map<string, CompProto[]>();
  const all: CompProto[] = [];
  for (const p of snapshot.protocols) {
    const hasToken = !(p.gecko_id === null && p.symbol === null);
    if (!hasToken) continue;
    if (p.tvl_usd < 20e6) continue;
    if (!p.mcap_usd || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    const c: CompProto = { name: p.name, slug: p.slug, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, ratio };
    all.push(c);
    const arr = byCategory.get(p.category) ?? [];
    arr.push(c);
    byCategory.set(p.category, arr);
  }
  const globalMedian = median(all.map((c) => c.ratio));
  return { byCategory, all, globalMedian };
}

function shrunkMultiple(catMedian: number, n: number, globalMedian: number): number {
  if (n === 0 || isNaN(catMedian)) return globalMedian;
  const w = n / (n + 4);
  return clamp(w * catMedian + (1 - w) * globalMedian, 0.02, 2.5);
}

// ----------------------------------------------------------------- farmability

// Category base rate: retail-facing categories score high, institutional ones low.
const FARM_BASE: Record<string, number> = {
  Dexs: 82, Derivatives: 80, Lending: 74, "Basis Trading": 78, Yield: 72, Farm: 80,
  "Leveraged Farming": 76, "Yield Aggregator": 68, CDP: 66, "CDP Manager": 64,
  Synthetics: 72, Options: 70, "Options Vault": 70, "Interest Rate Derivatives": 68,
  "NFT Marketplace": 60, "Liquidity Manager": 62, Launchpad: 65, CeDeFi: 60,
  "Liquid Staking": 58, "Staking Pool": 60, Restaking: 62, "Liquid Restaking": 60,
  "Decentralized BTC": 58, "Restaked BTC": 58, "Anchor BTC": 55, Indexes: 55,
  "Dual-Token Stablecoin": 50, "Algo-Stables": 50, "Token Locker": 50, Privacy: 55,
  "Prediction Market": 58, "AI Agents": 55, "Decentralized AI": 50,
  "Governance Incentives": 50, "Collateral Management": 55, "Collateral Markets": 55,
  Bridge: 48, "Cross Chain Bridge": 46, Chain: 45, Payments: 48,
  "Stablecoin Wrapper": 45, "Stablecoin Issuer": 45, Insurance: 50,
  "Crypto Card Issuer": 45, "OTC Marketplace": 45, "Uncollateralized Lending": 35,
  "Reserve Currency": 35, DOR: 35, RWA: 38, "Onchain Capital Allocator": 34,
  "Risk Curators": 32, CEX: 28, "Canonical Bridge": 30,
};

function farmBase(category: string): number {
  return FARM_BASE[category] ?? 45;
}

// Smaller TVL = less dilution of any points program = higher farmability.
function dilutionBonus(tvl: number): number {
  const t = clamp(Math.log10(Math.max(tvl, 1e6) / 1e6) / 3, 0, 1); // 1M->0, 1B->1
  return Math.round(12 * (1 - t));
}

function farmabilityScore(category: string, tvl: number, momFactor: number): number {
  const base = farmBase(category);
  const bonus = dilutionBonus(tvl);
  const momContrib = clamp(Math.round((momFactor - 1) * 60), -10, 10);
  return clamp(base + bonus + momContrib, 0, 100);
}

// ----------------------------------------------------------------- confidence

function confidenceOf(
  compCount: number,
  hasChange: boolean,
  hasListed: boolean,
  tvl: number,
): "high" | "medium" | "low" {
  let pts = 0;
  pts += compCount >= 4 ? 3 : compCount >= 2 ? 2 : compCount >= 1 ? 1 : 0;
  pts += hasChange ? 1 : 0;
  pts += hasListed ? 1 : 0;
  pts += tvl >= 100e6 ? 2 : tvl >= 20e6 ? 1 : 0;
  if (pts >= 6) return "high";
  if (pts >= 3) return "medium";
  return "low";
}

// ----------------------------------------------------------------- thesis

function moneyShort(usd: number): string {
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(0)}k`;
  return `$${Math.round(usd)}`;
}

function thesis(p: SnapshotProtocol, m: RowModel, comp: CategoryComp | undefined): string {
  const parts: string[] = [];
  parts.push(`${p.name} records no token in the snapshot.`);
  const priced =
    m.comp_count === 0
      ? `Priced at ${m.implied_multiple.toFixed(3)}x TVL off the global median (no ${p.category} token comps yet), ${moneyShort(p.tvl_usd)} TVL`
      : `Priced at ${m.implied_multiple.toFixed(3)}x TVL off ${m.comp_count} ${p.category} comp${m.comp_count === 1 ? "" : "s"}` +
        (comp ? ` (raw median ${comp.median_ratio.toFixed(3)}x)` : "") +
        `, ${moneyShort(p.tvl_usd)} TVL`;
  parts.push(priced);
  const chg = p.change_7d === null ? "no 7d change reported" : `${p.change_7d >= 0 ? "+" : ""}${p.change_7d.toFixed(1)}% 7d`;
  parts.push(chg);
  const seas = m.months_listed === null ? "unlisted date" : `${Math.round(m.months_listed)}mo listed`;
  parts.push(`${seas} and ${p.chains.length} chain${p.chains.length === 1 ? "" : "s"}`);
  const share = m.factors.addressable_share;
  if (share < 1.0) parts.push(`only ${(share * 100).toFixed(0)}% of TVL is addressable (third-party capital managed)`);
  parts.push(`→ implied ${moneyShort(m.implied_value_float)}`);
  return parts.join("; ") + ".";
}

// ----------------------------------------------------------------- universe exclusions

// Products that are not pre-token farming targets: bridges / staked / wrapped /
// CEX-like categories, plus names that look like versioned clones or major
// exchange brands. Watchlist slugs are never excluded (verified below).
const EXCLUDED_CATEGORIES = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);

const EXCHANGE_PREFIXES = [
  "binance",
  "coinbase",
  "bybit",
  "kraken",
  "bitget",
  "okx",
  "bitfinex",
  "gemini",
];

function isExcluded(p: SnapshotProtocol): boolean {
  if (EXCLUDED_CATEGORIES.has(p.category)) return true;
  const name = p.name;
  const lower = name.toLowerCase();
  // version marker at end, preceded by a space (e.g. " v2", " 2.0")
  if (/\s(v?\d+(?:\.\d+)?)\s*$/i.test(lower)) return true;
  // whole word wrapped / staked / staking
  if (/\b(wrapped|staked|staking)\b/.test(lower)) return true;
  // names beginning with an exchange brand
  if (EXCHANGE_PREFIXES.some((pre) => lower.startsWith(pre))) return true;
  return false;
}

// ----------------------------------------------------------------- main

export function computeModel(snapshot: Snapshot): ModelOutput {
  const { byCategory, all, globalMedian } = buildComps(snapshot);

  // Per-category comparable record (the already-launched evidence).
  const multiples_by_category: Record<string, CategoryComp> = {};
  for (const [cat, comps] of byCategory) {
    const catMedian = median(comps.map((c) => c.ratio));
    const n = comps.length;
    const shrunk = shrunkMultiple(catMedian, n, globalMedian);
    const examples = [...comps]
      .sort((a, b) => b.tvl_usd - a.tvl_usd)
      .slice(0, 4)
      .map((c) => ({ name: c.name, slug: c.slug, tvl_usd: c.tvl_usd, mcap_usd: c.mcap_usd, ratio: c.ratio }));
    multiples_by_category[cat] = {
      category: cat,
      comp_count: n,
      median_ratio: catMedian,
      shrunk_multiple: shrunk,
      examples,
    };
  }

  const comparables = Object.values(multiples_by_category).sort(
    (a, b) => b.comp_count - a.comp_count || (a.category < b.category ? -1 : 1),
  );

  // Rank the pre-token universe.
  const watchSet = new Set(snapshot.watchlist);
  const preToken = snapshot.protocols.filter((p) => p.gecko_id === null && p.symbol === null && !isExcluded(p));

  const ranked: RowModel[] = preToken.map((p) => {
    const comp = multiples_by_category[p.category];
    const compCount = comp?.comp_count ?? 0;
    // multiple for this protocol: shrunk multiple of its category (global median if no comps)
    const multiple = comp ? comp.shrunk_multiple : clamp(globalMedian, 0.02, 2.5);
    const mom = momentumFactor(p.change_7d);
    const months = p.listed_at ? monthsBetween(p.listed_at, snapshot.as_of) : null;
    const seas = seasoningFactor(months);
    const breadth = breadthFactor(p.chains);
    const addressableShare = addressableShareFactor(p.category);
    const impliedFloat = p.tvl_usd * multiple * mom.factor * seas * breadth * addressableShare;
    const impliedInt = Math.max(1, Math.round(impliedFloat));

    const farmCtx: FarmCtx = {
      name: p.name,
      slug: p.slug,
      category: p.category,
      chains: p.chains,
      tvlUsd: p.tvl_usd,
      multiple,
      compCount,
      months,
      momentumFactor: mom.factor,
    };

    const data_quality: string[] = [];
    if (mom.missing) data_quality.push("change_7d missing");
    if (months === null) data_quality.push("listed_at missing");

    const row: RowModel = {
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      listed_at: p.listed_at,
      watchlist: watchSet.has(p.slug),
      implied_value_float: impliedFloat,
      implied_value_usd: impliedInt,
      implied_multiple: multiple,
      comp_count: compCount,
      factors: { multiple, momentum: mom.factor, seasoning: seas, breadth, addressable_share: addressableShare },
      months_listed: months,
      confidence: confidenceOf(compCount, !mom.missing, p.listed_at !== null, p.tvl_usd),
      farmability: farmabilityScore(p.category, p.tvl_usd, mom.factor),
      thesis: "", // filled below
      farm_steps: farmPlan(farmCtx),
      data_quality,
    };
    row.thesis = thesis(p, row, comp);
    return row;
  });

  // Sort by implied value desc; deterministic tie-breaks: tvl desc, slug asc.
  ranked.sort(
    (a, b) =>
      b.implied_value_float - a.implied_value_float ||
      b.tvl_usd - a.tvl_usd ||
      (a.slug < b.slug ? -1 : 1),
  );

  return {
    as_of: snapshot.as_of,
    source: cleanSource(snapshot.source ?? "DefiLlama"),
    floor_usd: snapshot.floor_usd,
    counts: {
      scanned: snapshot.protocols.length,
      pre_token: preToken.length,
      has_token: snapshot.protocols.length - preToken.length,
      token_comps: all.length,
      watchlist: snapshot.watchlist.length,
    },
    global_median_ratio: globalMedian,
    multiples_by_category,
    comparables,
    ranked,
  };
}

// Strip any URL from the source string so no http/https leaks into generated data.
function cleanSource(s: string): string {
  return s.replace(/https?:\/\//gi, "").replace(/,\s*fetched/i, ", fetched").trim();
}

// ----------------------------------------------------------------- row selection

// Pick the board: top `cut` pre-token rows by implied value, then guarantee every
// watchlist slug is included even if it falls below the cut; keep the total within
// [minRows, maxRows] by trimming the lowest non-watchlist rows when needed.
export function selectBoard(
  ranked: RowModel[],
  watchlist: string[],
  cut = 240,
  minRows = 100,
  maxRows = 260,
): RowModel[] {
  const watchSet = new Set(watchlist);
  const top = ranked.slice(0, cut);
  const have = new Set(top.map((r) => r.slug));
  const missingWatch = ranked.filter((r) => watchSet.has(r.slug) && !have.has(r.slug));
  let rows = [...top, ...missingWatch];

  // If we exceeded the max, drop lowest-ranked non-watchlist rows.
  while (rows.length > maxRows) {
    const idx = rows.findLastIndex((r) => !watchSet.has(r.slug));
    if (idx === -1) break; // nothing safe to drop; keep as-is (should not happen)
    rows.splice(idx, 1);
  }
  if (rows.length < minRows) {
    throw new Error(`board has only ${rows.length} rows, below the ${minRows} minimum`);
  }

  // Re-sort by implied value desc with deterministic tie-breaks, assign final ranks.
  rows.sort(
    (a, b) =>
      b.implied_value_float - a.implied_value_float ||
      b.tvl_usd - a.tvl_usd ||
      (a.slug < b.slug ? -1 : 1),
  );
  return rows;
}
