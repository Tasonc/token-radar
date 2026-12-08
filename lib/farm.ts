// lib/farm.ts — concrete per-protocol farm plan generation.
//
// Pure, deterministic (no Date/Math.random). Each plan is 5-6 steps; every step
// states an action, a concrete size scaled to the protocol's TVL tier, an expected
// dollar cost (gas/fees) and a time budget (minutes/hours/holding weeks). Plans are
// framed as descriptive onchain usage — "if a token comes, usage like this is what
// points programs have rewarded" — never as a promised airdrop or financial advice.
//
// The templates branch on category family and are parameterised by the protocol's
// main chain, TVL tier and the model's computed multiple / comp count.

export interface FarmCtx {
  name: string;
  slug: string;
  category: string;
  chains: string[];
  tvlUsd: number;
  multiple: number; // shrunk category multiple (mcap/tvl)
  compCount: number; // token comps in this category
  months: number | null; // seasoning months, null = listed_at missing
  momentumFactor: number;
}

// --- TVL tiers: a personal sample deposit + volume target + fee guess, by scale ---
interface Tier {
  label: string;
  deposit: number; // central sample deposit in USD
  depositRange: string;
  volumeTarget: string; // weekly volume target string
  feeCost: number; // typical gas/fee cost per cycle in USD
  depositCap: string; // risk cap string
}

function tvlTier(tvl: number): Tier {
  const t = tvl;
  if (t >= 5e9) return tier("mega", 5000, "3k-8k", "50k-200k", 25, "5k");
  if (t >= 1e9) return tier("large", 3000, "1.8k-4.5k", "30k-100k", 20, "3k");
  if (t >= 5e8) return tier("big", 2000, "1.2k-3k", "20k-60k", 15, "2k");
  if (t >= 1e8) return tier("mid", 1000, "600-1.5k", "10k-30k", 12, "1k");
  if (t >= 5e7) return tier("solid", 500, "300-750", "5k-15k", 8, "500");
  if (t >= 2e7) return tier("small", 250, "150-375", "2k-8k", 5, "250");
  return tier("micro", 100, "60-150", "1k-3k", 3, "100");
}

function tier(label: string, deposit: number, range: string, vol: string, fee: number, cap: string): Tier {
  return { label, deposit, depositRange: range, volumeTarget: vol, feeCost: fee, depositCap: cap };
}

// --- gas estimate by primary chain ---
function primaryChain(chains: string[]): string {
  if (chains.length === 0) return "its native chain";
  if (chains.includes("Ethereum")) return "Ethereum";
  if (chains.includes("Solana")) return "Solana";
  return chains[0];
}

const L2 = new Set([
  "Base", "Arbitrum", "Optimism", "Polygon", "Polygon zkEVM", "Linea", "Scroll",
  "zkSync Era", "Mantle", "Sonic", "opBNB", "Blast", "Metis", "Celo", "Avalanche",
  "Binance", "Unichain", "X Layer", "Moonbeam", "Gnosis", "xDai", "Sei", "Sui",
  "Aptos", "Starknet", "Near", "Injective", "Osmosis", "Cosmos", "Plasma", "Monad",
  "MegaETH", "Scroll", "Zora", "Eclipse",
]);

const EVM = new Set(["Ethereum", ...Array.from(L2)]);

function walletFor(chain: string): string {
  if (chain === "Solana") return "a Solana wallet (Phantom or Solflare)";
  if (chain === "Bitcoin") return "a Bitcoin wallet (Unisat or Xverse)";
  if (EVM.has(chain)) return "an EVM wallet (Rabby or MetaMask)";
  return `a ${chain} wallet`;
}

function gasFor(chain: string): number {
  if (chain === "Ethereum") return 15;
  if (chain === "Solana") return 0.5;
  if (chain === "Bitcoin") return 4;
  if (L2.has(chain)) return 1;
  return 3;
}

function gasNote(chains: string[]): { cost: number; chain: string } {
  const chain = primaryChain(chains);
  return { cost: gasFor(chain), chain };
}

// --- category families ---
type Family =
  | "lending"
  | "dex"
  | "derivatives"
  | "yield"
  | "staking"
  | "bridge"
  | "rwa"
  | "cex"
  | "generic";

function familyOf(category: string): Family {
  const c = category.toLowerCase();
  if (/(cdp|lending|collateral management|uncollateralized|collateral markets)/.test(c)) return "lending";
  if (/(dex|liquidity manager|amm)/.test(c)) return "dex";
  if (/(derivatives|basis trading|options|synthetics|interest rate|perp)/.test(c)) return "derivatives";
  if (/(yield|farm|leverage)/.test(c)) return "yield";
  if (/(staking|restaking|liquid staking)/.test(c)) return "staking";
  if (/(bridge)/.test(c)) return "bridge";
  if (/(rwa|capital allocator|risk curator|reserve|onchain capital)/.test(c)) return "rwa";
  if (/(cex)/.test(c)) return "cex";
  return "generic";
}

// The framing clause appended to the core loop step (kept short, factual, no promise).
const FRAME = "If a token comes, usage like this is what points programs have rewarded.";

// Build the 5-6 step plan. Returns string[] of length 5 or 6.
export function farmPlan(ctx: FarmCtx): string[] {
  const tierInfo = tvlTier(ctx.tvlUsd);
  const gas = gasNote(ctx.chains);
  const feeStr = `$${tierInfo.feeCost}`;
  const name = ctx.name;
  const cat = ctx.category;
  const chain = gas.chain;
  const step: string[] = [];

  // Step 1 — wallet setup on its main chain.
  step.push(
    `Set up ${walletFor(chain)} on ${chain}, fund it with ~$${tierInfo.deposit} of a stablecoin plus ~$${gas.cost.toFixed(2)} for gas, and connect to ${name}'s app; ~10 min one-time setup.`,
  );

  // Step 2 — core deposit/trade loop for its category family.
  step.push(coreLoop(ctx, tierInfo, feeStr, chain));

  // Step 3 — repeat / weekly consistency.
  step.push(
    `Repeat the core action weekly on the same wallet for 8-12 weeks so the activity reads as consistent usage rather than a one-off; each cycle ~${feeStr} in gas and ~5-10 min of attention.`,
  );

  // Step 4 — risk step.
  step.push(
    `Keep total position size under $${tierInfo.depositCap} (about 0.5% of bankroll), avoid max leverage and single-asset concentration, and exit (withdraw or repay) if ${name}'s TVL drops >30% in 7 days, an oracle or admin pause is announced, or the 7d change slips below -25%.`,
  );

  // Step 5 — tracking step.
  step.push(
    `Watch ${name}'s TVL, 7d change and active-user count each week (this board tracks TVL and 7d change), and log your wallet's cumulative deposits and volume; pause farming if TVL stays below $${thresholdFor(ctx.tvlUsd)} for two weeks running.`,
  );

  // Step 6 — optional rebalance step for volume/farming categories.
  const fam = familyOf(ctx.category);
  if (fam === "dex" || fam === "derivatives" || fam === "bridge" || fam === "yield") {
    step.push(
      `Rebalance toward the deepest pool or lowest-spread route when weights shift >15% or spreads widen, aiming for steady weekly volume (${tierInfo.volumeTarget}) rather than one large move; ~10 min/week.`,
    );
  }

  return step;
}

function coreLoop(ctx: FarmCtx, t: Tier, feeStr: string, chain: string): string {
  const name = ctx.name;
  const cat = ctx.category;
  const fam = familyOf(ctx.category);
  const vol = t.volumeTarget;
  const range = t.depositRange;
  const hold = "4-week hold";
  switch (fam) {
    case "lending":
      return `Deposit $${range} of a bluechip (ETH or USDC) into ${name}'s ${cat} market and borrow against it up to 55% LTV, optionally looping 2x to lift onchain activity; expect ~${feeStr} in gas/fees per cycle and a ${hold}. ${FRAME}`;
    case "dex":
      return `Provide $${range} of liquidity to ${name}'s deepest ${cat} pool and route ~${vol} of swaps through it weekly, earning fees and building volume history; expect ~${feeStr} gas per adjustment and a ${hold}. ${FRAME}`;
    case "derivatives":
      return `Open a $${range} hedged position on ${name} (perp or basis spread), keeping delta near flat and margin funded with stables; expect ~${feeStr} in fees per cycle and a 2-4 week hold. ${FRAME}`;
    case "yield":
      return `Deposit $${range} into ${name}'s ${cat} vault and let it auto-compound for 4-6 weeks, topping up once mid-period; expect ~${feeStr} gas to enter and exit. ${FRAME}`;
    case "staking":
      return `Stake or restake $${range} through ${name}'s ${cat} contract and hold the receipt token for 4-8 weeks, compounding rewards once; expect ~${feeStr} gas. ${FRAME}`;
    case "bridge":
      return `Bridge $${range} across ${name}'s route in 3-4 small transactions over a week to build genuine volume history; expect ~${feeStr} in gas and bridge fees total. ${FRAME}`;
    case "rwa":
      return `Allocate $${range} into ${name}'s ${cat} vault or curated strategy and hold for 6-8 weeks, reviewing the underlying asset mix once; expect ~${feeStr} gas. ${FRAME}`;
    case "cex":
      return `Trade ~${vol} of weekly spot volume on ${name} across 4-5 small orders on high-liquidity pairs, keeping balances on-platform 2-3 weeks and routing withdrawals to a ${chain} wallet; expect ~${feeStr} in withdrawal/network fees. ${FRAME}`;
    default:
      return `Deposit $${range} into ${name}'s ${cat} product and hold for 4 weeks, interacting once more mid-period; expect ~${feeStr} gas. ${FRAME}`;
  }
}

// A TVL-aware "pause" threshold: 60% of current TVL, rounded to a readable scale.
function thresholdFor(tvl: number): string {
  const thr = tvl * 0.6;
  if (thr >= 1e9) return `${(thr / 1e9).toFixed(1)}B`;
  if (thr >= 1e6) return `${(thr / 1e6).toFixed(0)}M`;
  if (thr >= 1e3) return `${(thr / 1e3).toFixed(0)}k`;
  return `${Math.round(thr)}`;
}
