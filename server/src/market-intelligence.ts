import type { Route } from './api.ts';
import { assetKey } from '../../shared/src/wallet-inventory.ts';
import { familyOf } from '../../shared/src/chains.ts';
import { chainName } from '../../shared/src/chain-names.ts';
import { EXTRA_EVM_CHAINS } from '../../shared/src/evm-chains.ts';
import { CHAIN_SOURCES } from './icons.ts';

// Market data for the Portfolio Intelligence page, from CoinGecko. The key stays on this server.
//
// Endpoints used (CoinGecko API v3, both documented under the Demo/public plan; see README for plan notes):
//   GET /onchain/networks/{network}/tokens/multi/{addresses}   price, 24h volume, pool reserves (liquidity), name, symbol, icon, coin id. Up to 30 addresses per call.
//   GET /coins/markets?ids=...&sparkline=true                  price, 24h change, volume, market cap and 7 days of hourly prices for coins CoinGecko lists.
// Nothing is invented: a field CoinGecko did not return stays null and the page says it is unavailable.

/**
 * 1Click blockchain id -> CoinGecko on-chain (GeckoTerminal) network id. These are only the known starting points: every other network is
 * discovered from CoinGecko itself (see MarketIntelligence.refreshCoverage), which reads /onchain/networks and /asset_platforms.
 */
export const ONCHAIN_NETWORK: Record<string, string> = {
  sol: 'solana', eth: 'eth', base: 'base', arb: 'arbitrum', op: 'optimism', pol: 'polygon_pos', bsc: 'bsc', avax: 'avax', hood: 'robinhood',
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
  sol: 'solana', eth: 'ethereum', base: 'ethereum', arb: 'ethereum', op: 'ethereum', scroll: 'ethereum', hood: 'ethereum',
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
  /** why liquidityUsd is null (which part of CoinGecko had nothing), or null when it is there */
  liquidityNote: string | null;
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
  /** learn which networks CoinGecko covers from /onchain/networks and /asset_platforms (a handful of calls a day, in the background) */
  discover?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string, err?: unknown) => void;
}

interface Entry { at: number; info: MarketInfo }

/** What CoinGecko itself says it covers. */
interface Coverage {
  /** asset platform id -> on-chain network id */
  onchainByPlatform: Map<string, string>;
  /** EVM chain id -> asset platform id */
  platformByChainId: Map<number, string>;
  /** asset platform id -> native coin id */
  nativeByPlatform: Map<string, string>;
}

export class MarketIntelligence {
  private o: Required<Omit<MarketOptions, 'apiKey'>> & { apiKey?: string };
  private cache = new Map<string, Entry>();
  private lastCallAt = 0;
  private backoffUntil = 0;
  private coverage: Coverage | null = null;
  private coverageAt = 0;
  private coverageRetryAt = 0;
  private coverageInflight: Promise<void> | null = null;

  constructor(o: MarketOptions = {}) {
    this.o = {
      fetchFn: o.fetchFn ?? fetch,
      baseUrl: (o.baseUrl ?? 'https://api.coingecko.com/api/v3').replace(/\/+$/, ''),
      apiKey: o.apiKey,
      ttlMs: o.ttlMs ?? 5 * 60_000,
      minGapMs: o.minGapMs ?? 2_200,
      maxCallsPerRequest: o.maxCallsPerRequest ?? 6,
      discover: o.discover ?? false,
      now: o.now ?? Date.now,
      sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      log: o.log ?? ((m, e) => console.warn(m, e)),
    };
  }

  /** `allow404`: a 404 means "CoinGecko does not list this" and returns null instead of throwing. */
  private async getJson(path: string, allow404 = false): Promise<unknown> {
    const wait = this.lastCallAt + this.o.minGapMs - this.o.now();
    if (wait > 0) await this.o.sleep(wait);
    this.lastCallAt = this.o.now();
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.o.apiKey) headers[this.o.baseUrl.includes('pro-api') ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = this.o.apiKey;
    const res = await this.o.fetchFn(`${this.o.baseUrl}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 429) { this.backoffUntil = this.o.now() + 60_000; throw new Error('CoinGecko rate limit reached (429)'); }
    if (res.status === 404 && allow404) return null;
    if (!res.ok) throw new Error(`CoinGecko answered ${res.status}`);
    return res.json();
  }

  /**
   * Reads which networks CoinGecko covers, so a new network works without a code change. Never throws, never blocks a request: the first
   * requests use the built-in starting points, later ones also use what was learned. Refreshed every 24 hours, retried after 5 minutes on failure.
   */
  refreshCoverage(): Promise<void> {
    const t = this.o.now();
    if (this.coverage && t - this.coverageAt < 24 * 3_600_000) return Promise.resolve();
    if (t < this.coverageRetryAt || t < this.backoffUntil) return Promise.resolve();
    if (this.coverageInflight) return this.coverageInflight;
    this.coverageInflight = (async () => {
      try {
        const onchainByPlatform = new Map<string, string>();
        for (let page = 1; page <= 5; page++) {
          const rows = ((await this.getJson(`/onchain/networks?page=${page}`)) as any)?.data;
          if (!Array.isArray(rows) || rows.length === 0) break;
          for (const r of rows) {
            const id = text(r?.id, 60), plat = text(r?.attributes?.coingecko_asset_platform_id, 100);
            if (id && plat && !onchainByPlatform.has(plat)) onchainByPlatform.set(plat, id);
          }
        }
        const platformByChainId = new Map<number, string>();
        const nativeByPlatform = new Map<string, string>();
        const platforms = await this.getJson('/asset_platforms');
        for (const p of Array.isArray(platforms) ? platforms : []) {
          const id = text(p?.id, 100);
          if (!id) continue;
          if (typeof p.chain_identifier === 'number' && Number.isInteger(p.chain_identifier) && !platformByChainId.has(p.chain_identifier)) platformByChainId.set(p.chain_identifier, id);
          const native = text(p.native_coin_id, 100);
          if (native) nativeByPlatform.set(id, native);
        }
        this.coverage = { onchainByPlatform, platformByChainId, nativeByPlatform };
        this.coverageAt = this.o.now();
      } catch (e) {
        this.coverageRetryAt = this.o.now() + 5 * 60_000;
        this.o.log('CoinGecko network coverage lookup failed; using the built-in networks', e);
      } finally {
        this.coverageInflight = null;
      }
    })();
    return this.coverageInflight;
  }

  /** CoinGecko asset platform of a 1Click blockchain: the built-in table first, then a match on the EVM chain id. */
  private platformOf(chain: string): string | undefined {
    const known = CHAIN_SOURCES[chain]?.platform;
    if (known) return known;
    const id = EXTRA_EVM_CHAINS[chain]?.id;
    return id !== undefined ? this.coverage?.platformByChainId.get(id) : undefined;
  }

  /** CoinGecko on-chain network id: the built-in id, else the one CoinGecko lists for this chain's asset platform. */
  private onchainNetworkOf(chain: string): string | undefined {
    const known = ONCHAIN_NETWORK[chain];
    if (known) return known;
    const plat = this.platformOf(chain);
    return plat ? this.coverage?.onchainByPlatform.get(plat) : undefined;
  }

  /** Native coin id: the built-in one, else what CoinGecko says the platform's native coin is, else the chain's coin in the icon table. */
  private nativeCoinOf(chain: string): string | undefined {
    const known = NATIVE_COIN_ID[chain];
    if (known) return known;
    const plat = this.platformOf(chain);
    return (plat ? this.coverage?.nativeByPlatform.get(plat) : undefined) ?? CHAIN_SOURCES[chain]?.coin;
  }

  /** Never throws. Every requested asset gets an entry; failures come back as 'error' (or the last good copy marked stale). */
  async get(assets: MarketAssetInput[]): Promise<Record<string, MarketInfo>> {
    if (this.o.discover) void this.refreshCoverage();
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
    const base = (key: string): MarketInfo => ({ key, status: 'not_found', name: null, symbol: null, image: null, coingeckoId: null, priceUsd: null, change24hPct: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, liquidityNote: null, sparkline: null, observedAt: null, stale: false });
    for (const [key] of todo) fresh.set(key, base(key));
    const failed = new Set<string>();
    const deferred = new Set<string>();

    // 1. On-chain data, one call per network and 30 addresses. Natives are looked up by their wrapped token (liquidity only).
    const byNet = new Map<string, { key: string; addr: string; native: boolean }[]>();
    for (const [key, a] of todo) {
      const net = this.onchainNetworkOf(a.network);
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

    // 1b. Tokens on networks without on-chain data (NEAR): look each contract up on the coin's asset platform. The coin id it returns lets step 2 add price history, volume and market cap.
    for (const [key, a] of todo) {
      const platform = this.platformOf(a.network);
      if (!platform || a.contract === null || this.onchainNetworkOf(a.network)) continue;
      if (!budgetLeft()) { deferred.add(key); continue; }
      calls++;
      try {
        const row = (await this.getJson(`/coins/${platform}/contract/${encodeURIComponent(a.contract)}`, true)) as any;
        const id = text(row?.id, 100);
        if (!id) continue; // not listed: stays 'not_found'
        Object.assign(fresh.get(key)!, { coingeckoId: id, name: text(row.name), symbol: text(row.symbol, 20)?.toUpperCase() ?? null, image: imageUrl(row.image?.small ?? row.image?.large) });
      } catch (e) {
        this.o.log(`CoinGecko contract lookup failed on ${platform}`, e);
        failed.add(key);
      }
    }

    // 2. Listed coins: 7-day hourly history, 24h change, market volume and cap. Natives are listed by network; tokens by the id step 1 found.
    const idOf = new Map<string, string>();
    for (const [key, a] of todo) {
      const f = fresh.get(key)!;
      const id = a.contract === null ? this.nativeCoinOf(a.network) : f.coingeckoId;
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
      if (f.liquidityUsd === null) f.liquidityNote = this.noPoolReason(wanted.get(key)!);
      this.cache.set(key, { at: this.o.now(), info: f });
      out[key] = f;
    }
    if (this.cache.size > 1000) for (const k of [...this.cache.keys()].slice(0, this.cache.size - 1000)) this.cache.delete(k);
    return out;
  }

  /** Says which part of CoinGecko had no pool data, so "unavailable" is never a guess. */
  private noPoolReason(a: MarketAssetInput): string {
    if (!this.onchainNetworkOf(a.network)) return `CoinGecko's on-chain pool data does not cover ${chainName(a.network)}`;
    if (a.contract === null && !WRAPPED_NATIVE[a.network]) return `Native coin on ${chainName(a.network)}: its pools are not looked up yet`;
    return 'CoinGecko lists no pool for this token';
  }

  private fallback(key: string, status: 'error'): MarketInfo {
    const hit = this.cache.get(key);
    if (hit && hit.info.status === 'ok') return { ...hit.info, stale: true };
    return { key, status, name: null, symbol: null, image: null, coingeckoId: null, priceUsd: null, change24hPct: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, liquidityNote: null, sparkline: null, observedAt: null, stale: false };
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
