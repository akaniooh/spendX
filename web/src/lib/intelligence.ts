// Portfolio Intelligence: turns the wallet inventory + market data + route checks into table rows.
// No React and no chain libraries here, so every rule is testable.
import { toBaseUnits } from '../../../shared/src/amounts.ts';
import { SPENDABILITY_CONFIG, portfolioSpendability, scoreAsset } from '../../../shared/src/spendability.ts';
import type { MarketMetrics, PortfolioSpendability, RouteEvidence, RouteState, Spendability } from '../../../shared/src/spendability.ts';
import { usdValue } from '../../../shared/src/wallet-inventory.ts';
import type { InventoryAsset, SupportStatus } from '../../../shared/src/wallet-inventory.ts';
import type { MarketInfo } from '../../../server/src/market-intelligence.ts';
import type { RouteResult } from '../../../server/src/route-intelligence.ts';

export type { MarketInfo, RouteResult };

/** A route check in the page's hands: still running, finished, or failed to run at all. */
export type RouteSlot = { status: 'loading' } | { status: 'done'; result: RouteResult; receivedAt: number } | { status: 'failed'; message: string };

export interface IntelRow {
  asset: InventoryAsset;
  /** what to show as the asset's name: CoinGecko's, else the catalog symbol, else "Unknown token" (never a made-up one) */
  title: string;
  symbol: string;
  /** logo from CoinGecko, only for tokens CoinGecko itself lists (an unlisted token's logo is whatever its creator chose) */
  icon: string | null;
  /** CoinGecko lists this coin. False means name, symbol and logo come from unverified on-chain data. */
  verified: boolean;
  /** the price was dropped because an unlisted token has too little liquidity behind it to trust */
  priceIgnored: boolean;
  priceUsd: number | null;
  valueUsd: number | null;
  market: MarketInfo | null;
  /** loading: not answered yet. none: neither CoinGecko nor NEAR Intents has anything. error: the lookup failed. partial: CoinGecko has nothing (or could not be reached) but the NEAR Intents token list prices it. */
  marketState: 'loading' | 'ok' | 'none' | 'error' | 'partial';
  routeSlot: RouteSlot | null;
  /** the route verdict the score uses; a quote older than its validity counts as not checked */
  routeState: RouteState;
  routeStale: boolean;
  /** the amount the score and the route check assumed spending */
  spendUsd: number;
  spend: Spendability;
}

/**
 * A token CoinGecko does not list is only known from on-chain metadata and one or two pools, and both can be faked: anyone can
 * mint a token called "USDC", or seed a tiny pool at a silly price. Such a price is used only with real liquidity behind it.
 */
export const MIN_LIQUIDITY_FOR_UNVERIFIED_PRICE_USD = 25_000;

export const shortMint = (m: string) => (m.length > 12 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m);

export function marketMetricsOf(m: MarketInfo | null): MarketMetrics | null {
  if (!m || (m.status !== 'ok' && m.liquidityUsd === null)) return null;
  return { priceUsd: m.priceUsd, change24hPct: m.change24hPct, volume24hUsd: m.volume24hUsd, marketCapUsd: m.marketCapUsd, liquidityUsd: m.liquidityUsd, liquidityNote: m.liquidityNote, sparkline: m.sparkline, observedAt: m.observedAt };
}

/** The amount (USD) to assume spending for this holding: the chosen amount, but never more than the holding is worth. Null under $1 (too small to quote). */
export function probeAmountUsd(valueUsd: number | null, spendUsd: number): number | null {
  if (valueUsd === null || !(valueUsd >= 1)) return null;
  return Math.min(spendUsd, Math.floor(valueUsd));
}

const exactValue = (a: InventoryAsset, price: number | null): number | null => {
  let raw = a.amountRaw;
  if (raw === null) { try { raw = toBaseUnits(a.amount, a.decimals); } catch { return null; } }
  return usdValue(raw, a.decimals, price);
};

export function routeEvidenceFor(support: SupportStatus, slot: RouteSlot | null, now: number): { evidence: RouteEvidence; stale: boolean } {
  if (support === 'unsupported') return { evidence: { state: 'not_supported' }, stale: false };
  if (support === 'unknown') return { evidence: { state: 'unknown' }, stale: false };
  if (!slot || slot.status === 'loading') return { evidence: { state: 'not_checked' }, stale: false };
  if (slot.status === 'failed') return { evidence: { state: 'unknown' }, stale: false };
  const r = slot.result;
  const age = now - slot.receivedAt;
  if (age > Math.min(SPENDABILITY_CONFIG.routeStaleMs, r.validForSeconds * 1000)) return { evidence: { state: 'not_checked' }, stale: true };
  // The most cost-effective working probe is the one that returns the most USD for the same amount sent.
  const best = r.probes.filter((p) => p.ok).sort((a, b) => (b.amountOutUsd ?? -1) - (a.amountOutUsd ?? -1))[0];
  return { evidence: { state: r.state, estimatedOutUsd: best?.amountOutUsd ?? null, amountUsd: r.amountUsd, checkedAt: Date.parse(r.checkedAt) }, stale: false };
}

export function buildRows(args: {
  inventory: InventoryAsset[];
  market: Record<string, MarketInfo>;
  marketLoading: boolean;
  routes: Record<string, RouteSlot>;
  spendUsd: number;
  now: number;
}): IntelRow[] {
  return args.inventory.map((asset) => {
    const m = args.market[asset.key] ?? null;
    const cgState: IntelRow['marketState'] = !m ? (args.marketLoading ? 'loading' : 'none')
      : m.status === 'pending' ? 'loading' : m.status === 'error' ? (m.priceUsd !== null ? 'ok' : 'error') : m.status === 'not_found' && m.liquidityUsd === null ? 'none' : 'ok';
    // Each source covers for the other: with nothing from CoinGecko, the NEAR Intents price still counts; with no NEAR Intents price, CoinGecko's does.
    const marketState: IntelRow['marketState'] = (cgState === 'none' || cgState === 'error') && asset.catalogPriceUsd !== null ? 'partial' : cgState;
    // The 1Click catalog price is what the existing Portfolio uses; CoinGecko covers everything else.
    const verified = asset.source === 'catalog-scan' || !!m?.coingeckoId;
    const priceIgnored = asset.catalogPriceUsd === null && !verified && m?.priceUsd != null && (m.liquidityUsd ?? 0) < MIN_LIQUIDITY_FOR_UNVERIFIED_PRICE_USD;
    const priceUsd = asset.catalogPriceUsd ?? (priceIgnored ? null : m?.priceUsd ?? null);
    const valueUsd = exactValue(asset, priceUsd);
    const symbol = m?.symbol ?? asset.symbol ?? 'Unknown';
    const title = m?.name ?? asset.name ?? (asset.symbol ? asset.symbol : asset.contract ? `Unknown token ${shortMint(asset.contract)}` : 'Unknown token');
    const slot = args.routes[asset.key] ?? null;
    const { evidence, stale } = routeEvidenceFor(asset.support, slot, args.now);
    const spendUsd = probeAmountUsd(valueUsd, args.spendUsd) ?? args.spendUsd;
    return {
      asset, title, symbol, icon: verified ? m?.image ?? null : null, verified, priceIgnored, priceUsd, valueUsd, market: m, marketState,
      routeSlot: slot, routeState: evidence.state, routeStale: stale, spendUsd,
      spend: scoreAsset({ market: marketMetricsOf(m), route: evidence, spendUsd }),
    };
  });
}

export interface RowFilter { network: string; support: 'all' | 'supported' | 'unsupported'; query: string }

export function filterRows(rows: IntelRow[], f: RowFilter): IntelRow[] {
  const q = f.query.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.network !== 'all' && r.asset.network !== f.network) return false;
    if (f.support === 'supported' && r.asset.support !== 'supported') return false;
    if (f.support === 'unsupported' && r.asset.support === 'supported') return false;
    // Search matches the name, the symbol, or the contract/mint (so a pasted mint finds its token).
    return !q || r.title.toLowerCase().includes(q) || r.symbol.toLowerCase().includes(q) || (r.asset.contract ?? '').toLowerCase().includes(q);
  });
}

export type SortKey = 'value' | 'score';

/** Largest first. Rows with no value / no score go last, then by name, so the order never jumps around. */
export function sortRows(rows: IntelRow[], by: SortKey): IntelRow[] {
  const val = (r: IntelRow) => (by === 'value' ? r.valueUsd : r.spend.score);
  return [...rows].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x !== null && y !== null && x !== y) return y - x;
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    return a.title.localeCompare(b.title) || a.asset.key.localeCompare(b.asset.key);
  });
}

export interface Overview extends PortfolioSpendability {
  discovered: number;
  supported: number;
  withRoute: number;
  /** assets whose route has not been confirmed yet (still checking or not checked) */
  routePending: number;
}

export function overviewOf(rows: IntelRow[]): Overview {
  const p = portfolioSpendability(rows.map((r) => ({ valueUsd: r.valueUsd, spendability: r.spend })));
  return {
    ...p,
    discovered: rows.length,
    supported: rows.filter((r) => r.asset.support === 'supported').length,
    withRoute: rows.filter((r) => r.routeState === 'available').length,
    routePending: rows.filter((r) => r.asset.support === 'supported' && (r.routeState === 'not_checked' || r.routeSlot?.status === 'loading')).length,
  };
}

/** Which held assets are worth a live route check: supported, priced, and worth at least $1. */
export function routeCandidates(rows: IntelRow[]): IntelRow[] {
  return rows.filter((r) => r.asset.support === 'supported' && r.asset.catalogAssetId && r.asset.address && probeAmountUsd(r.valueUsd, 1) !== null);
}

export function confidenceLabel(c: Spendability['confidence']): string {
  return c === 'high' ? 'High confidence' : c === 'medium' ? 'Medium confidence' : c === 'low' ? 'Low confidence' : 'No data';
}

export function routeLabel(state: RouteState, stale: boolean): string {
  if (stale) return 'Quote expired';
  switch (state) {
    case 'available': return 'Route available';
    case 'unavailable': return 'No route right now';
    case 'not_supported': return 'Not supported';
    case 'unknown': return 'Route unknown';
    default: return 'Not checked';
  }
}

/** Plain "5 min ago" style label for an observation time. */
export function ageLabel(iso: string | null, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 'time unknown';
  const m = Math.max(0, Math.round((now - t) / 60_000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
