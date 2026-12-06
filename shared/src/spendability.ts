// The Spendability Index: how practical is this asset to spend through SpendX?
// Pure and deterministic. Every number comes from a measurement passed in; nothing is guessed, and a missing measurement
// is "unavailable" (never 0, never 100). Weights and thresholds all live in SPENDABILITY_CONFIG, nowhere else.

export const SPENDABILITY_CONFIG = {
  /** share of the 0-100 score each component can carry. Must add up to 1. */
  weights: { route: 0.35, conversion: 0.10, liquidity: 0.20, stability: 0.20, activity: 0.15 },
  /** the amount (USD) the person is assumed to want to spend; liquidity is judged against it */
  defaultSpendUsd: 100,
  /** Stability: daily volatility = stdev of hourly log returns over the last 7 days x sqrt(24). 0.1%/day scores 100, 8%/day scores 0. */
  stability: { bestDailyVol: 0.001, worstDailyVol: 0.08, minPoints: 48 },
  /** Conversion efficiency: what the live quote loses to fees and slippage, as a share of the amount sent. 0.5% or less scores 100, 5% or more scores 0. */
  conversion: { bestCost: 0.005, worstCost: 0.05 },
  /** Liquidity: on-chain pool reserves of the token (USD) divided by the amount to spend. 10x scores 0, 1000x scores 100 (log scale). */
  liquidity: { minRatio: 10, maxRatio: 1000, /** best score a single live quote can earn when CoinGecko has no pool data: one size tested is not proof of deep reserves */ quoteDepthCap: 80 },
  /** Activity: 24h trading volume (USD). $50k scores 0, $50M scores 100 (log scale). Volume above `washTurnover` x market cap is capped, as it is often unreliable. */
  activity: { minVolumeUsd: 50_000, maxVolumeUsd: 50_000_000, washTurnover: 2, washCap: 60 },
  /** share of the weights that must be measurable for the confidence label */
  confidence: { high: 0.85, medium: 0.55 },
  /** an asset needs at least this share of weights measurable to count in the portfolio score */
  minCoverageForPortfolio: 0.6,
  /** a live route quote older than this is shown as stale and re-checked */
  routeStaleMs: 2 * 60_000,
} as const;

export type ComponentKey = 'route' | 'conversion' | 'liquidity' | 'stability' | 'activity';

/** 'not_supported': not in the 1Click catalog. 'unavailable': in the catalog, but the live quote failed. 'unknown'/'not_checked': no verdict. */
export type RouteState = 'available' | 'unavailable' | 'not_supported' | 'unknown' | 'not_checked';

export interface MarketMetrics {
  priceUsd: number | null;
  change24hPct: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
  /** on-chain pool reserves of this token, USD. Null when CoinGecko has no pool data for it. */
  liquidityUsd: number | null;
  /** why liquidityUsd is null, when the server knows */
  liquidityNote?: string | null;
  /** hourly prices, oldest first, about 7 days. Null when CoinGecko has no history for the asset. */
  sparkline: number[] | null;
  observedAt: string | null;
}

export interface RouteEvidence {
  state: RouteState;
  /** from a live dry quote when state is 'available' */
  estimatedOutUsd?: number | null;
  amountUsd?: number | null;
  checkedAt?: number | null;
}

export interface ComponentScore {
  key: ComponentKey;
  weight: number;
  /** 0-100, or null when it could not be calculated */
  score: number | null;
  detail: string;
  /** who measured it, when it matters: a liquidity score can come from CoinGecko pools or, as a fallback, from a live NEAR Intents quote */
  source?: 'coingecko' | 'nearintents';
}

export type Confidence = 'high' | 'medium' | 'low' | 'none';

export interface Spendability {
  /** weighted over the components that could be measured; null when none could */
  score: number | null;
  /** the market components alone (liquidity, stability, activity), so excellent markets never hide a missing route */
  marketScore: number | null;
  /** true only with a working live quote */
  spendable: boolean;
  /** share of the total weight that could be measured, 0-1 */
  coverage: number;
  confidence: Confidence;
  components: ComponentScore[];
  explanation: string;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const round = (x: number) => Math.round(x * 10) / 10;

/** Daily volatility from hourly prices: stdev of log returns x sqrt(24). Null when there are too few usable points. */
export function dailyVolatility(prices: number[] | null | undefined): number | null {
  if (!prices || prices.length < SPENDABILITY_CONFIG.stability.minPoints) return null;
  if (!prices.every((p) => finite(p) && p > 0)) return null; // a broken series is worse than none
  const r: number[] = [];
  for (let i = 1; i < prices.length; i++) r.push(Math.log(prices[i] / prices[i - 1]));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}

const money = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}k` : `$${n.toFixed(0)}`);

function routeComponent(r: RouteEvidence): ComponentScore {
  const weight = SPENDABILITY_CONFIG.weights.route;
  switch (r.state) {
    case 'available': return { key: 'route', weight, score: 100, detail: r.estimatedOutUsd != null && r.amountUsd != null ? `Live quote works: about ${money(r.estimatedOutUsd)} back for ${money(r.amountUsd)}` : 'Live quote works' };
    case 'unavailable': return { key: 'route', weight, score: 0, detail: 'Listed by SpendX, but the live quote failed' };
    case 'not_supported': return { key: 'route', weight, score: 0, detail: 'Not in the SpendX (NEAR Intents) token list' };
    case 'unknown': return { key: 'route', weight, score: null, detail: 'The route check did not give an answer' };
    default: return { key: 'route', weight, score: null, detail: 'Route not checked yet' };
  }
}

/** 0-100 for a conversion cost (a fraction of the amount sent): best at or under `bestCost`, zero at or over `worstCost`. */
function costScore(cost: number): number {
  const { bestCost, worstCost } = SPENDABILITY_CONFIG.conversion;
  return round(100 * (1 - clamp01((cost - bestCost) / (worstCost - bestCost))));
}

/** Cost of converting, from the live quote itself (never from CoinGecko prices): 1 - (USD out / USD in). */
function conversionComponent(r: RouteEvidence): ComponentScore {
  const { bestCost, worstCost } = SPENDABILITY_CONFIG.conversion;
  const weight = SPENDABILITY_CONFIG.weights.conversion;
  if (r.state !== 'available' || !finite(r.estimatedOutUsd) || !finite(r.amountUsd) || r.amountUsd <= 0) return { key: 'conversion', weight, score: null, detail: 'Needs a live quote' };
  const cost = Math.max(0, 1 - r.estimatedOutUsd / r.amountUsd);
  return { key: 'conversion', weight, score: costScore(cost), detail: `The quote loses about ${(cost * 100).toFixed(2)}% to fees and slippage` };
}

function liquidityComponent(m: MarketMetrics, spendUsd: number, r: RouteEvidence): ComponentScore {
  const { minRatio, maxRatio } = SPENDABILITY_CONFIG.liquidity;
  const weight = SPENDABILITY_CONFIG.weights.liquidity;
  if (!finite(m.liquidityUsd) || m.liquidityUsd < 0 || !(spendUsd > 0)) {
    // CoinGecko has no pool data: fall back to what a live NEAR Intents quote shows about how much the market absorbs.
    if (r.state === 'available' && finite(r.estimatedOutUsd) && finite(r.amountUsd) && r.amountUsd > 0) {
      const cost = Math.max(0, 1 - r.estimatedOutUsd / r.amountUsd);
      return { key: 'liquidity', weight, score: Math.min(SPENDABILITY_CONFIG.liquidity.quoteDepthCap, costScore(cost)), source: 'nearintents',
        detail: `${m.liquidityNote ?? 'No on-chain pool data from CoinGecko'}. A live NEAR Intents quote for ${money(r.amountUsd)} lost about ${(cost * 100).toFixed(2)}%, so the market absorbs at least that size` };
    }
    return { key: 'liquidity', weight, score: null, detail: m.liquidityNote ?? 'No on-chain pool data available' };
  }
  const ratio = m.liquidityUsd / spendUsd;
  const score = ratio <= 0 ? 0 : 100 * clamp01((Math.log10(ratio) - Math.log10(minRatio)) / (Math.log10(maxRatio) - Math.log10(minRatio)));
  return { key: 'liquidity', weight, score: round(score), detail: `${money(m.liquidityUsd)} in pools, ${Math.round(ratio).toLocaleString('en-US')}x a ${money(spendUsd)} spend`, source: 'coingecko' };
}

function stabilityComponent(m: MarketMetrics): ComponentScore {
  const { bestDailyVol, worstDailyVol } = SPENDABILITY_CONFIG.stability;
  const weight = SPENDABILITY_CONFIG.weights.stability;
  const vol = dailyVolatility(m.sparkline);
  if (vol === null) return { key: 'stability', weight, score: null, detail: 'Not enough price history' };
  const score = 100 * (1 - clamp01((vol - bestDailyVol) / (worstDailyVol - bestDailyVol)));
  return { key: 'stability', weight, score: round(score), detail: `${(vol * 100).toFixed(2)}% daily volatility over 7 days` };
}

function activityComponent(m: MarketMetrics): ComponentScore {
  const { minVolumeUsd, maxVolumeUsd, washTurnover, washCap } = SPENDABILITY_CONFIG.activity;
  const weight = SPENDABILITY_CONFIG.weights.activity;
  if (!finite(m.volume24hUsd) || m.volume24hUsd < 0) return { key: 'activity', weight, score: null, detail: 'No trading volume available' };
  let score = m.volume24hUsd <= 0 ? 0 : 100 * clamp01((Math.log10(m.volume24hUsd) - Math.log10(minVolumeUsd)) / (Math.log10(maxVolumeUsd) - Math.log10(minVolumeUsd)));
  let detail = `${money(m.volume24hUsd)} traded in 24h`;
  if (finite(m.marketCapUsd) && m.marketCapUsd > 0 && m.volume24hUsd / m.marketCapUsd > washTurnover) {
    score = Math.min(score, washCap);
    detail += ' (unusually high against market cap, so capped: reported volume can be unreliable)';
  }
  return { key: 'activity', weight, score: round(score), detail };
}

function confidenceOf(coverage: number): Confidence {
  const c = SPENDABILITY_CONFIG.confidence;
  return coverage >= c.high ? 'high' : coverage >= c.medium ? 'medium' : coverage > 0 ? 'low' : 'none';
}

/** Plain-language reason, built only from the component results above. */
function explain(components: ComponentScore[], route: RouteEvidence, marketScore: number | null, coverage: number): string {
  const by = (k: ComponentKey) => components.find((c) => c.key === k)!;
  const good = (k: ComponentKey) => (by(k).score ?? -1) >= 70;
  const weak = (k: ComponentKey) => by(k).score !== null && (by(k).score as number) < 40;
  const names: Record<ComponentKey, string> = { route: 'route', conversion: 'conversion cost', liquidity: 'liquidity', stability: 'price stability', activity: 'trading activity' };
  const market: ComponentKey[] = ['liquidity', 'stability', 'activity'];
  const conv = by('conversion');
  const strengths = market.filter(good).map((k) => names[k]);
  const weaknesses = market.filter(weak).map((k) => names[k]);
  const missing = market.filter((k) => by(k).score === null).map((k) => names[k]);
  const join = (a: string[]) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

  let marketPart: string;
  if (marketScore === null) marketPart = 'No market data could be measured';
  else if (strengths.length && !weaknesses.length) marketPart = `Good ${join(strengths)}`;
  else if (strengths.length) marketPart = `Good ${join(strengths)}, but weak ${join(weaknesses)}`;
  else if (weaknesses.length) marketPart = `Weak ${join(weaknesses)}`;
  else marketPart = 'Middling market conditions';

  let routePart: string;
  switch (route.state) {
    case 'available': routePart = 'a SpendX route works right now'; break;
    case 'unavailable': routePart = 'it is listed by SpendX but the live quote failed, so it is not spendable right now'; break;
    case 'not_supported': routePart = 'it is not supported by SpendX, so it cannot be spent through it'; break;
    case 'unknown': routePart = 'the route check did not give an answer'; break;
    default: routePart = 'the route has not been checked yet';
  }
  const joiner = route.state === 'available' ? 'and' : 'but';
  const sentence = `${marketPart}${marketScore === null ? ';' : `, ${joiner}`} ${routePart}.`;
  const gaps = [...(by('route').score === null ? ['route'] : []), ...(route.state === 'available' && conv.score === null ? ['conversion cost'] : []), ...missing];
  return coverage < 1 && gaps.length ? `${sentence} Not measured: ${join(gaps)}.` : sentence;
}

/** The Spendability Index of one asset. */
export function scoreAsset(input: { market: MarketMetrics | null; route: RouteEvidence; spendUsd?: number }): Spendability {
  const spendUsd = input.spendUsd ?? SPENDABILITY_CONFIG.defaultSpendUsd;
  const m: MarketMetrics = input.market ?? { priceUsd: null, change24hPct: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, sparkline: null, observedAt: null };
  const components = [routeComponent(input.route), conversionComponent(input.route), liquidityComponent(m, spendUsd, input.route), stabilityComponent(m), activityComponent(m)];

  const measured = components.filter((c) => c.score !== null);
  const weightSum = measured.reduce((s, c) => s + c.weight, 0);
  const total = components.reduce((s, c) => s + c.weight, 0);
  const score = weightSum > 0 ? round(measured.reduce((s, c) => s + (c.score as number) * c.weight, 0) / weightSum) : null;

  const mk = components.filter((c) => c.key !== 'route' && c.key !== 'conversion' && c.source !== 'nearintents' && c.score !== null);
  const mkWeight = mk.reduce((s, c) => s + c.weight, 0);
  const marketScore = mkWeight > 0 ? round(mk.reduce((s, c) => s + (c.score as number) * c.weight, 0) / mkWeight) : null;

  // Conversion cost only exists for a working route, so it is only expected (and its absence only counted) when there is one.
  const expected = components.filter((c) => c.key !== 'conversion' || input.route.state === 'available');
  const coverage = weightSum / expected.reduce((a, c) => a + c.weight, 0);
  return {
    score, marketScore, spendable: input.route.state === 'available', coverage, confidence: confidenceOf(coverage), components,
    explanation: explain(components, input.route, marketScore, coverage),
  };
}

// ---- Portfolio roll-up --------------------------------------------------------------------------------------------

export interface PortfolioRow { valueUsd: number | null; spendability: Spendability }

export interface PortfolioSpendability {
  /** value-weighted score of the spendable assets that have enough data; null when there are none */
  score: number | null;
  totalValueUsd: number;
  /** USD value of assets with a working route */
  spendableValueUsd: number;
  /** share of the priced portfolio value that is spendable now, 0-1 (null when nothing is priced) */
  spendableShare: number | null;
  /** value of assets that count toward `score` */
  scoredValueUsd: number;
  /** assets without a price are not in any USD figure; they are counted here so the gap is visible */
  unpricedCount: number;
}

/** Only assets with a working route and enough measurable data count toward the score. Unsupported assets never do, whatever their market looks like. */
export function portfolioSpendability(rows: PortfolioRow[]): PortfolioSpendability {
  const priced = rows.filter((r) => finite(r.valueUsd) && r.valueUsd > 0);
  const total = priced.reduce((s, r) => s + (r.valueUsd as number), 0);
  const spendable = priced.filter((r) => r.spendability.spendable);
  const scored = spendable.filter((r) => r.spendability.score !== null && r.spendability.coverage >= SPENDABILITY_CONFIG.minCoverageForPortfolio);
  const scoredValue = scored.reduce((s, r) => s + (r.valueUsd as number), 0);
  return {
    score: scoredValue > 0 ? round(scored.reduce((s, r) => s + (r.valueUsd as number) * (r.spendability.score as number), 0) / scoredValue) : null,
    totalValueUsd: total,
    spendableValueUsd: spendable.reduce((s, r) => s + (r.valueUsd as number), 0),
    spendableShare: total > 0 ? spendable.reduce((s, r) => s + (r.valueUsd as number), 0) / total : null,
    scoredValueUsd: scoredValue,
    unpricedCount: rows.length - priced.length,
  };
}

// ---- Suggested actions --------------------------------------------------------------------------------------------

export interface ActionInput { title: string; valueUsd: number | null; support: 'supported' | 'unsupported' | 'unknown'; spendability: Spendability; routeState: RouteState }

export interface SuggestedAction { kind: 'unsupported' | 'no_route' | 'volatile' | 'thin_data' | 'concentration'; text: string }

const usd0 = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

/** Advice built only from measured facts, largest holdings first. Never promises a route or a price. */
export function suggestActions(rows: ActionInput[], max = 5): SuggestedAction[] {
  const out: SuggestedAction[] = [];
  const byValue = [...rows].filter((r) => finite(r.valueUsd) && r.valueUsd >= 1).sort((a, b) => (b.valueUsd as number) - (a.valueUsd as number));
  for (const r of byValue) {
    const v = usd0(r.valueUsd as number);
    const stab = r.spendability.components.find((c) => c.key === 'stability');
    if (r.support === 'unsupported') out.push({ kind: 'unsupported', text: `${r.title} (${v}) is not supported by SpendX. To spend that value, move it into a supported asset such as USDC first, outside SpendX.` });
    else if (r.routeState === 'unavailable') out.push({ kind: 'no_route', text: `${r.title} (${v}) is listed, but SpendX could not get a live quote for it. Check again later, or pay with another asset.` });
    else if (r.routeState === 'available' && stab && stab.score !== null && stab.score < 40) out.push({ kind: 'volatile', text: `${r.title} (${v}) can be spent, but its price moves a lot. Its value may change before you pay, so a stable asset is safer for payments.` });
    else if (r.routeState === 'available' && r.spendability.coverage < SPENDABILITY_CONFIG.minCoverageForPortfolio) out.push({ kind: 'thin_data', text: `${r.title} (${v}) has a working route but little market data, so its score is a partial assessment.` });
  }
  const total = byValue.reduce((s, r) => s + (r.valueUsd as number), 0);
  const spendable = byValue.filter((r) => r.spendability.spendable).reduce((s, r) => s + (r.valueUsd as number), 0);
  if (total > 0 && spendable / total < 0.5 && byValue.some((r) => r.routeState === 'available' || r.routeState === 'not_checked')) {
    out.push({ kind: 'concentration', text: `Only ${Math.round((spendable / total) * 100)}% of your priced value is spendable through SpendX right now.` });
  }
  return out.slice(0, max);
}
