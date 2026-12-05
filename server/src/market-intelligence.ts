import type { Route } from './api.ts';
import { assetKey } from '../../shared/src/wallet-inventory.ts';
import { familyOf } from '../../shared/src/chains.ts';

// Market data for the Portfolio Intelligence page, from CoinGecko. The key stays on this server.
//
// Endpoints used (CoinGecko API v3, both documented under the Demo/public plan; see README for plan notes):
//   GET /onchain/networks/{network}/tokens/multi/{addresses}   price, 24h volume, pool reserves (liquidity), name, symbol, icon, coin id. Up to 30 addresses per call.
//   GET /coins/markets?ids=...&sparkline=true                  price, 24h change, volume, market cap and 7 days of hourly prices for coins CoinGecko lists.
// Nothing is invented: a field CoinGecko did not return stays null and the page says it is unavailable.

/** 1Click blockchain id -> CoinGecko on-chain network id. Networks missing here simply get no on-chain (liquidity) data. */
export const ONCHAIN_NETWORK: Record<string, string> = {
  sol: 'solana', eth: 'eth', base: 'base', arb: 'arbitrum', op: 'optimism', pol: 'polygon_pos', bsc: 'bsc', avax: 'avax',
};

/** Native coins have no contract. Their pools are on-chain under the wrapped token, which is used here for liquidity only. */
export const WRAPPED_NATIVE: Record<string, string> = {
  sol: 'So11111111111111111111111111111111111111112',
  eth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arb: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  op: '0x4200000000000000000000000000000000000006',
  pol: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
  bsc: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  avax: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
};

/** The CoinGecko coin id of each network's native coin (for price history). */
export const NATIVE_COIN_ID: Record<string, string> = {
  sol: 'solana', eth: 'ethereum', base: 'ethereum', arb: 'ethereum', op: 'ethereum', scroll: 'ethereum',
  near: 'near', bsc: 'binancecoin', pol: 'polygon-ecosystem-token', avax: 'avalanche-2', gnosis: 'xdai',
};

export interface MarketAssetInput { network: string; contract: string | null }

export interface MarketInfo {
  key: string;
  status: 'ok' | 'not_found' | 'error' | 'pending';
  name: string | null;
  symbol: string | null;
  image: string | null;
  coingeckoId: string | null;
  priceUsd: number | null;
  change24hPct: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
  /** reserves of this token across its on-chain pools, USD (not trading volume) */
  liquidityUsd: number | null;
  /** hourly prices, oldest first, last 7 days */
  sparkline: number[] | null;
  /** ISO time CoinGecko's data was last updated, or when this server fetched it */
  observedAt: string | null;
  /** true when this is the last good copy because CoinGecko could not be reached just now */
  stale: boolean;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const num = (x: unknown): number | null => {
  const n = typeof x === 'string' && x.trim() !== '' ? Number(x) : x;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};
const text = (x: unknown, max = 80): string | null => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : null);
const imageUrl = (x: unknown): string | null => {
  if (typeof x !== 'string') return null;
  try { const u = new URL(x); return u.protocol === 'https:' ? u.toString() : null; } catch { return null; }
};

export function validAsset(a: unknown): a is MarketAssetInput {
  if (!a || typeof a !== 'object') return false;
  const { network, contract } = a as Record<string, unknown>;
  if (typeof network !== 'string' || !/^[a-z0-9]{2,12}$/.test(network)) return false;
  if (contract === null) return true;
  if (typeof contract !== 'string' || contract.length > 128) return false;
  const fam = familyOf(network);
  return fam === 'svm' ? BASE58.test(contract) : fam === 'evm' ? EVM.test(contract) : /^[a-z0-9._-]{2,64}$/.test(contract);
}

/** Pure: one on-chain token row (JSON:API shape) -> the fields we use. Unknown or malformed fields become null. */
export function parseOnchainToken(row: unknown): { address: string; name: string | null; symbol: string | null; image: string | null; coinId: string | null;
  priceUsd: number | null; volume24hUsd: number | null; liquidityUsd: number | null; marketCapUsd: number | null; lastTrade: string | null } | null {
  const a = (row as any)?.attributes;
  if (!a || typeof a.address !== 'string') return null;
  const ts = num(a.last_trade_timestamp);
  return {
    address: a.address, name: text(a.name), symbol: text(a.symbol, 20), image: imageUrl(a.image_url ?? a.image),
    coinId: text(a.coingecko_coin_id, 100), priceUsd: num(a.price_usd), volume24hUsd: num(a.volume_usd?.h24),
    liquidityUsd: num(a.total_reserve_in_usd), marketCapUsd: num(a.market_cap_usd),
    lastTrade: ts ? new Date(ts * 1000).toISOString() : null,
  };
}

/** Pure: a /coins/markets row. A sparkline with any non-positive or non-numeric point is dropped whole. */
export function parseMarketRow(row: unknown) {
  const r = row as any;
  if (!r || typeof r.id !== 'string') return null;
  const raw = r.sparkline_in_7d?.price;
  const spark = Array.isArray(raw) && raw.length >= 24 && raw.every((p: unknown) => typeof p === 'number' && Number.isFinite(p) && p > 0)
    ? (raw as number[]).map((p) => Number(p.toPrecision(8))) : null;
  const pct = typeof r.price_change_percentage_24h === 'number' && Number.isFinite(r.price_change_percentage_24h) ? r.price_change_percentage_24h : null;
  return {
    id: r.id as string, name: text(r.name), symbol: text(r.symbol, 20)?.toUpperCase() ?? null, image: imageUrl(r.image),
    priceUsd: num(r.current_price), change24hPct: pct, volume24hUsd: num(r.total_volume), marketCapUsd: num(r.market_cap),
    sparkline: spark, updatedAt: typeof r.last_updated === 'string' && !Number.isNaN(Date.parse(r.last_updated)) ? new Date(r.last_updated).toISOString() : null,
  };
}

export interface MarketOptions {
  fetchFn?: typeof fetch;
  baseUrl?: string;
  apiKey?: string;
  /** how long a fetched answer is reused */
  ttlMs?: number;
  /** least time between two CoinGecko requests (the Demo plan allows about 30 a minute) */
  minGapMs?: number;
  /** most network calls one request may start; the rest come back 'pending' and the page asks again */
  maxCallsPerRequest?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
}

interface Entry { at: number; info: MarketInfo }

export class MarketIntelligence {
  private o: Required<Omit<MarketOptions, 'apiKey'>> & { apiKey?: string };
  private cache = new Map<string, Entry>();
  private lastCallAt = 0;
  private backoffUntil = 0;

  constructor(o: MarketOptions = {}) {
    this.o = {
      fetchFn: o.fetchFn ?? fetch,
      baseUrl: (o.baseUrl ?? 'https://api.coingecko.com/api/v3').replace(/\/+$/, ''),
      apiKey: o.apiKey,
      ttlMs: o.ttlMs ?? 5 * 60_000,
      minGapMs: o.minGapMs ?? 2_200,
      maxCallsPerRequest: o.maxCallsPerRequest ?? 6,
      now: o.now ?? Date.now,
      sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      log: o.log ?? ((m, e) => console.warn(m, e)),
    };
  }

  private async getJson(path: string): Promise<unknown> {
    const wait = this.lastCallAt + this.o.minGapMs - this.o.now();
    if (wait > 0) await this.o.sleep(wait);
    this.lastCallAt = this.o.now();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.o.apiKey) headers[this.o.baseUrl.includes('pro-api') ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.o.apiKey;
    const res = await this.o.fetchFn(`${this.o.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 429) { this.backoffUntil = this.o.now() + 60_000; throw new Error('CoinGecko rate limit reached (429)'); }
    if (!res.ok) throw new Error(`CoinGecko answered ${res.status}`);
    return res.json();
  }

  /** Never throws. Every requested asset gets an entry; failures come back as 'error' (or the last good copy marked stale). */
  async get(assets: MarketAssetInput[]): Promise<Record<string, MarketInfo>> {
    const out: Record<string, MarketInfo> = {};
    const wanted = new Map<string, MarketAssetInput>();
    for (const a of assets) wanted.set(assetKey(a.network, a.contract), a);
    const t = this.o.now();

    const todo: [string, MarketAssetInput][] = [];
    for (const [key, a] of wanted) {
      const hit = this.cache.get(key);
      if (hit && t - hit.at < this.o.ttlMs && hit.info.status !== 'error') out[key] = hit.info;
      else todo.push([key, a]);
    }
    if (todo.length === 0) return out;

    if (t < this.backoffUntil) {
      for (const [key] of todo) out[key] = this.fallback(key, 'error');
      return out;
    }

    let calls = 0;
    const budgetLeft = () => calls < this.o.maxCallsPerRequest;
    const fresh = new Map<string, MarketInfo>();
    const base = (key: string): MarketInfo => ({ key, status: 'not_found', name: null, symbol: null, image: null, coingeckoId: null, priceUsd: null, change24hPct: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, sparkline: null, observedAt: null, stale: false });
    for (const [key] of todo) fresh.set(key, base(key));
    const failed = new Set<string>();
    const deferred = new Set<string>();

    // 1. On-chain data, one call per network and 30 addresses. Natives are looked up by their wrapped token (liquidity only).
    const byNet = new Map<string, { key: string; addr: string; native: boolean }[]>();
    for (const [key, a] of todo) {
      const net = ONCHAIN_NETWORK[a.network];
      const addr = a.contract ?? WRAPPED_NATIVE[a.network];
      if (!net || !addr) continue;
      byNet.set(net, [...(byNet.get(net) ?? []), { key, addr, native: a.contract === null }]);
    }
    for (const [net, items] of byNet) {
      for (let i = 0; i < items.length; i += 30) {
        const chunk = items.slice(i, i + 30);
        if (!budgetLeft()) { for (const c of chunk) deferred.add(c.key); continue; }
        calls++;
        try {
          const list = ((await this.getJson(`/onchain/networks/${net}/tokens/multi/${chunk.map((c) => c.addr).join(',')}`)) as any)?.data;
          const rows = new Map<string, NonNullable<ReturnType<typeof parseOnchainToken>>>();
          for (const row of Array.isArray(list) ? list : []) {
            const p = parseOnchainToken(row);
            if (p) rows.set(EVM.test(p.address) ? p.address.toLowerCase() : p.address, p);
          }
          for (const c of chunk) {
            const p = rows.get(EVM.test(c.addr) ? c.addr.toLowerCase() : c.addr);
            if (!p) continue;
            const f = fresh.get(c.key)!;
            f.liquidityUsd = p.liquidityUsd;
            if (c.native) continue; // a wrapped token's price, volume and identity are not the native coin's: only its pool depth is used
            Object.assign(f, { status: 'ok', name: p.name, symbol: p.symbol, image: p.image, coingeckoId: p.coinId, priceUsd: p.priceUsd,
              volume24hUsd: p.volume24hUsd, marketCapUsd: p.marketCapUsd, observedAt: p.lastTrade ?? new Date(this.o.now()).toISOString() });
          }
        } catch (e) {
          this.o.log(`CoinGecko on-chain lookup failed on ${net}`, e);
          for (const c of chunk) failed.add(c.key);
        }
      }
    }

    // 2. Listed coins: 7-day hourly history, 24h change, market volume and cap. Natives are listed by network; tokens by the id step 1 found.
    const idOf = new Map<string, string>();
    for (const [key, a] of todo) {
      const f = fresh.get(key)!;
      const id = a.contract === null ? NATIVE_COIN_ID[a.network] : f.coingeckoId;
      if (id) idOf.set(key, id);
    }
    const ids = [...new Set(idOf.values())];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      if (!budgetLeft()) { for (const [k, id] of idOf) if (chunk.includes(id)) deferred.add(k); continue; }
      calls++;
      try {
        const rows = await this.getJson(`/coins/markets?vs_currency=usd&ids=${encodeURIComponent(chunk.join(','))}&order=market_cap_desc&per_page=250&page=1&sparkline=true&price_change_percentage=24h`);
        const byId = new Map<string, NonNullable<ReturnType<typeof parseMarketRow>>>();
        for (const r of Array.isArray(rows) ? rows : []) { const p = parseMarketRow(r); if (p) byId.set(p.id, p); }
        for (const [key, id] of idOf) {
          const p = byId.get(id);
          const f = fresh.get(key);
          if (!p || !f || !chunk.includes(id)) continue;
          f.status = 'ok'; f.coingeckoId = id;
          // CoinGecko's market figures are preferred over the single-pool figures; anything it lacks keeps the on-chain value.
          f.name = p.name ?? f.name; f.symbol = p.symbol ?? f.symbol; f.image = p.image ?? f.image;
          f.priceUsd = p.priceUsd ?? f.priceUsd; f.change24hPct = p.change24hPct; f.volume24hUsd = p.volume24hUsd ?? f.volume24hUsd;
          f.marketCapUsd = p.marketCapUsd ?? f.marketCapUsd; f.sparkline = p.sparkline; f.observedAt = p.updatedAt ?? f.observedAt;
        }
      } catch (e) {
        this.o.log('CoinGecko markets lookup failed', e);
        for (const [k, id] of idOf) if (chunk.includes(id)) failed.add(k);
      }
    }

    // 3. Settle. A fully failed lookup is an error (or the last good copy), never "not found"; skipped ones are pending.
    for (const [key] of todo) {
      const f = fresh.get(key)!;
      if (deferred.has(key) && f.status !== 'ok') { out[key] = { ...f, status: 'pending' }; continue; }
      if (failed.has(key) && f.status !== 'ok') { out[key] = this.fallback(key, 'error'); continue; }
      this.cache.set(key, { at: this.o.now(), info: f });
      out[key] = f;
    }
    if (this.cache.size > 1000) for (const k of [...this.cache.keys()].slice(0, this.cache.size - 1000)) this.cache.delete(k);
    return out;
  }

  private fallback(key: string, status: 'error'): MarketInfo {
    const hit = this.cache.get(key);
    if (hit && hit.info.status === 'ok') return { ...hit.info, stale: true };
    return { key, status, name: null, symbol: null, image: null, coingeckoId: null, priceUsd: null, change24hPct: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, sparkline: null, observedAt: null, stale: false };
  }
}

export const MAX_MARKET_ASSETS = 60;

/** POST /api/intelligence/market  { assets: [{ network, contract|null }] }  ->  { market: { [assetKey]: MarketInfo }, source } */
export function marketRoute(market: Pick<MarketIntelligence, 'get'>, o: { limit?: number; windowMs?: number; now?: () => number } = {}): Route {
  const limit = o.limit ?? 30, windowMs = o.windowMs ?? 60_000, now = o.now ?? Date.now;
  const hits = new Map<string, { n: number; reset: number }>();
  return {
    method: 'POST',
    path: '/api/intelligence/market',
    handler: async (req) => {
      const t = now(), who = req.ip ?? 'unknown';
      let h = hits.get(who);
      if (!h || h.reset <= t) { h = { n: 0, reset: t + windowMs }; hits.set(who, h); }
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      if (++h.n > limit) return { status: 429, body: { error: { code: 'rate_limited', message: 'Too many requests. Please wait a minute and try again.' } } };
      const assets = (req.body as { assets?: unknown } | null)?.assets;
      if (!Array.isArray(assets) || assets.length === 0 || assets.length > MAX_MARKET_ASSETS) {
        return { status: 400, body: { error: { code: 'invalid_body', message: `Send between 1 and ${MAX_MARKET_ASSETS} assets as { network, contract }` } } };
      }
      // One malformed entry (for example an odd token id) must not hide the rest: it is simply left out of the answer.
      const valid = assets.filter(validAsset);
      if (valid.length === 0) return { status: 400, body: { error: { code: 'invalid_body', message: 'No valid asset in the request' } } };
      return { status: 200, body: { market: await market.get(valid), source: 'Data by CoinGecko API' } };
    },
  };
}
