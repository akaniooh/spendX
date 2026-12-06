import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MarketIntelligence, marketRoute, parseMarketRow, parseOnchainToken, validAsset } from '../src/market-intelligence.ts';
import { assetKey } from '../../shared/src/wallet-inventory.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MEME = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';
const WSOL = 'So11111111111111111111111111111111111111112';
const spark = (n = 168) => Array.from({ length: n }, (_, i) => 1 + (i % 2) * 0.0003);

function fakeFetch(routes: Record<string, () => unknown>, seen: string[] = []) {
  return (async (url: string, init?: { headers?: Record<string, string> }) => {
    seen.push(url);
    for (const [frag, body] of Object.entries(routes)) {
      if (url.includes(frag)) {
        const b = body();
        if (b instanceof Response) return b;
        return new Response(JSON.stringify(b), { status: 200 });
      }
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
}
const onchainRow = (address: string, o: Record<string, unknown> = {}) => ({
  id: `solana_${address}`, attributes: { address, name: 'Some Token', symbol: 'SOME', image_url: 'https://assets.example/x.png', coingecko_coin_id: null,
    price_usd: '0.25', total_reserve_in_usd: '125000.5', volume_usd: { h24: '80000' }, last_trade_timestamp: '1789029026', ...o },
});
const mk = (f: typeof fetch, extra = {}) => new MarketIntelligence({ fetchFn: f, minGapMs: 0, sleep: async () => {}, log: () => {}, ...extra });

test('asset input validation: network + well-formed contract only', () => {
  assert.equal(validAsset({ network: 'sol', contract: USDC }), true);
  assert.equal(validAsset({ network: 'sol', contract: null }), true);
  assert.equal(validAsset({ network: 'sol', contract: '../etc/passwd' }), false);
  assert.equal(validAsset({ network: 'base', contract: '0x123' }), false);
  assert.equal(validAsset({ network: 'SOL!', contract: null }), false);
  assert.equal(validAsset(null), false);
});

test('parsers drop malformed values instead of passing them on', () => {
  const p = parseOnchainToken({ attributes: { address: MEME, name: 5, symbol: 'X', image_url: 'http://insecure/x.png', price_usd: 'abc', total_reserve_in_usd: '-4', volume_usd: { h24: '10' } } })!;
  assert.equal(p.name, null);
  assert.equal(p.image, null, 'only https images');
  assert.equal(p.priceUsd, null);
  assert.equal(p.liquidityUsd, null, 'negative is not a reserve');
  assert.equal(p.volume24hUsd, 10);
  assert.equal(parseOnchainToken({}), null);
  assert.equal(parseMarketRow({ id: 'a', sparkline_in_7d: { price: [...spark(30), 0] } })!.sparkline, null, 'a series with a zero is dropped whole');
  assert.equal(parseMarketRow({ id: 'a', sparkline_in_7d: { price: spark(168) } })!.sparkline!.length, 168);
});

test('an unlisted on-chain token gets price, volume and liquidity from pools, with no invented history', async () => {
  const seen: string[] = [];
  const m = mk(fakeFetch({ '/onchain/networks/solana/tokens/multi/': () => ({ data: [onchainRow(MEME)] }) }, seen));
  const r = await m.get([{ network: 'sol', contract: MEME }]);
  const info = r[assetKey('sol', MEME)];
  assert.equal(info.status, 'ok');
  assert.equal(info.priceUsd, 0.25);
  assert.equal(info.liquidityUsd, 125000.5);
  assert.equal(info.volume24hUsd, 80000);
  assert.equal(info.sparkline, null);
  assert.equal(info.change24hPct, null);
  assert.equal(seen.length, 1, 'no markets call without a CoinGecko id');
});

test('a listed token also gets 7-day hourly history; native SOL uses its coin id and the wrapped token only for pool depth', async () => {
  const seen: string[] = [];
  const m = mk(fakeFetch({
    '/onchain/networks/solana/tokens/multi/': () => ({ data: [
      onchainRow(USDC, { symbol: 'USDC', name: 'USD Coin', coingecko_coin_id: 'usd-coin', price_usd: '1.0' }),
      onchainRow(WSOL, { symbol: 'SOL', total_reserve_in_usd: '90000000', price_usd: '150' }),
    ] }),
    '/coins/markets': () => [
      { id: 'usd-coin', name: 'USDC', symbol: 'usdc', current_price: 1, total_volume: 5e9, market_cap: 3e10, price_change_percentage_24h: 0.01, sparkline_in_7d: { price: spark() }, last_updated: '2026-12-03T09:00:00.000Z' },
      { id: 'solana', name: 'Solana', symbol: 'sol', current_price: 150, total_volume: 3e9, market_cap: 7e10, price_change_percentage_24h: -2, sparkline_in_7d: { price: spark() }, last_updated: '2026-12-03T09:00:00.000Z' },
    ],
  }, seen));
  const r = await m.get([{ network: 'sol', contract: USDC }, { network: 'sol', contract: null }]);
  const usdc = r[assetKey('sol', USDC)], sol = r[assetKey('sol', null)];
  assert.equal(usdc.coingeckoId, 'usd-coin');
  assert.equal(usdc.sparkline!.length, 168);
  assert.equal(usdc.volume24hUsd, 5e9);
  assert.equal(sol.coingeckoId, 'solana');
  assert.equal(sol.liquidityUsd, 90_000_000);
  assert.equal(sol.change24hPct, -2);
  assert.equal(sol.priceUsd, 150);
  assert.equal(seen.filter((u) => u.includes('/coins/markets')).length, 1, 'one batched markets call for both');
});

test('answers are cached; a repeat request makes no new calls', async () => {
  const seen: string[] = [];
  const m = mk(fakeFetch({ '/onchain/networks/solana/tokens/multi/': () => ({ data: [onchainRow(MEME)] }) }, seen));
  await m.get([{ network: 'sol', contract: MEME }]);
  await m.get([{ network: 'sol', contract: MEME }]);
  assert.equal(seen.length, 1);
});

test('CoinGecko down: error without a cache, last good copy marked stale with one; never throws', async () => {
  let down = false;
  let t = 0;
  const f = (async () => (down ? new Response('x', { status: 500 }) : new Response(JSON.stringify({ data: [onchainRow(MEME)] }), { status: 200 }))) as unknown as typeof fetch;
  const m = mk(f, { ttlMs: 1000, now: () => t });
  down = true;
  assert.equal((await m.get([{ network: 'sol', contract: MEME }]))[assetKey('sol', MEME)].status, 'error');
  down = false; t = 5000;
  assert.equal((await m.get([{ network: 'sol', contract: MEME }]))[assetKey('sol', MEME)].status, 'ok');
  down = true; t = 20_000;
  const stale = (await m.get([{ network: 'sol', contract: MEME }]))[assetKey('sol', MEME)];
  assert.equal(stale.status, 'ok');
  assert.equal(stale.stale, true);
});

test('rate limit (429) pauses further CoinGecko calls instead of hammering', async () => {
  let calls = 0;
  const f = (async () => { calls++; return new Response('slow down', { status: 429 }); }) as unknown as typeof fetch;
  const m = mk(f, { now: () => 1000 });
  await m.get([{ network: 'sol', contract: MEME }]);
  await m.get([{ network: 'sol', contract: USDC }]);
  assert.equal(calls, 1);
});

test('a request that needs more calls than its budget returns the rest as pending', async () => {
  const m = mk(fakeFetch({ '/onchain/networks/': () => ({ data: [] }) }), { maxCallsPerRequest: 1 });
  const r = await m.get([{ network: 'sol', contract: MEME }, { network: 'eth', contract: '0xdac17f958d2ee523a2206206994597c13d831ec7' }]);
  const st = Object.values(r).map((x) => x.status).sort();
  assert.deepEqual(st, ['not_found', 'pending']);
});

test('the route validates its body and rate limits; the key is never in a response', async () => {
  const route = marketRoute({ get: async () => ({}) }, { limit: 2 });
  const req = (body: unknown) => ({ ip: '1.1.1.1', params: {}, body, headers: {} });
  assert.equal((await route.handler(req({ assets: [] }))).status, 400);
  assert.equal((await route.handler(req({ assets: [{ network: 'sol', contract: 'bad/addr' }] }))).status, 400);
  assert.equal((await route.handler(req({ assets: [{ network: 'sol', contract: null }] }))).status, 429);
  const ok = marketRoute({ get: async () => ({}) });
  const out = await ok.handler(req({ assets: [{ network: 'sol', contract: null }] }));
  assert.equal(out.status, 200);
  assert.match(JSON.stringify(out.body), /Data by CoinGecko API/);
});

test('the API key goes in a header, to https only, and never in the URL', async () => {
  const headers: Record<string, string>[] = []; const urls: string[] = [];
  const f = (async (u: string, init: { headers: Record<string, string> }) => { urls.push(u); headers.push(init.headers); return new Response(JSON.stringify({ data: [] }), { status: 200 }); }) as unknown as typeof fetch;
  await mk(f, { apiKey: 'SECRET' }).get([{ network: 'sol', contract: MEME }]);
  assert.equal(headers[0]['x-cg-demo-api-key'], 'SECRET');
  assert.ok(!urls[0].includes('SECRET'));
});

const marketRow = (id: string, price: number, symbol = id.slice(0, 4)) => ({ id, name: id, symbol, image: 'https://assets.example/c.png', current_price: price, total_volume: 1000, market_cap: 5000, price_change_percentage_24h: 1.5, sparkline_in_7d: { price: spark() }, last_updated: '2026-12-01T00:00:00Z' });

test('Robinhood Chain: on-chain pools use the robinhood network and its native coin is priced as ETH', async () => {
  const seen: string[] = [];
  const TOKEN = '0x' + 'ab'.repeat(20);
  const m = mk(fakeFetch({
    '/onchain/networks/robinhood/tokens/multi/': () => ({ data: [{ id: 'robinhood_x', attributes: { address: TOKEN, name: 'Hood Token', symbol: 'HOOD', image_url: null, coingecko_coin_id: null, price_usd: '2', total_reserve_in_usd: '900000', volume_usd: { h24: '4000' }, last_trade_timestamp: '1789029026' } }] }),
    '/coins/markets': () => [marketRow('ethereum', 3000)],
  }, seen));
  const r = await m.get([{ network: 'hood', contract: TOKEN }, { network: 'hood', contract: null }]);
  assert.equal(r[assetKey('hood', TOKEN)]!.status, 'ok');
  assert.equal(r[assetKey('hood', TOKEN)]!.liquidityUsd, 900000);
  const native = r[assetKey('hood', null)]!;
  assert.equal(native.status, 'ok');
  assert.equal(native.coingeckoId, 'ethereum');
  assert.equal(native.priceUsd, 3000);
  assert.ok(seen.some((u) => u.includes('/onchain/networks/robinhood/')));
});

test('NEAR: native NEAR and NEP-141 tokens are priced; a token CoinGecko does not list stays not_found', async () => {
  const seen: string[] = [];
  const m = mk(fakeFetch({
    '/coins/near-protocol/contract/wrap.near': () => ({ id: 'wrapped-near', name: 'Wrapped NEAR', symbol: 'wnear', image: { small: 'https://assets.example/w.png' } }),
    '/coins/near-protocol/contract/nope.near': () => new Response('{}', { status: 404 }),
    '/coins/markets': () => [marketRow('near', 3), marketRow('wrapped-near', 3.01, 'wnear')],
  }, seen));
  const r = await m.get([{ network: 'near', contract: null }, { network: 'near', contract: 'wrap.near' }, { network: 'near', contract: 'nope.near' }]);
  assert.equal(r[assetKey('near', null)]!.status, 'ok');
  const tok = r[assetKey('near', 'wrap.near')]!;
  assert.equal(tok.status, 'ok');
  assert.equal(tok.coingeckoId, 'wrapped-near');
  assert.equal(tok.symbol, 'WNEAR');
  assert.ok(tok.sparkline && tok.sparkline.length >= 24);
  assert.equal(r[assetKey('near', 'nope.near')]!.status, 'not_found');
});

test('networks are learned from CoinGecko: a network with no built-in on-chain id is queried once CoinGecko lists it', async () => {
  const seen: string[] = [];
  const TOKEN = '0x' + 'cd'.repeat(20);
  const routes = {
    '/onchain/networks?page=1': () => ({ data: [{ id: 'berachain', attributes: { name: 'Berachain', coingecko_asset_platform_id: 'berachain' } }] }),
    '/onchain/networks?page=2': () => ({ data: [] }),
    '/asset_platforms': () => [{ id: 'berachain', chain_identifier: 80094, native_coin_id: 'berachain-bera' }],
    '/onchain/networks/berachain/tokens/multi/': () => ({ data: [{ id: 'berachain_x', attributes: { address: TOKEN, name: 'Bera Token', symbol: 'BT', image_url: null, coingecko_coin_id: null, price_usd: '1', total_reserve_in_usd: '250000', volume_usd: { h24: '900' }, last_trade_timestamp: '1789029026' } }] }),
  };
  const m = mk(fakeFetch(routes, seen));
  const before = await m.get([{ network: 'bera', contract: TOKEN }]);
  assert.equal(before[assetKey('bera', TOKEN)]!.liquidityUsd, null);
  assert.match(before[assetKey('bera', TOKEN)]!.liquidityNote ?? '', /does not cover/);
  await m.refreshCoverage();
  const m2 = mk(fakeFetch(routes, seen));
  await m2.refreshCoverage();
  const after = await m2.get([{ network: 'bera', contract: TOKEN }]);
  assert.equal(after[assetKey('bera', TOKEN)]!.liquidityUsd, 250000);
  assert.equal(after[assetKey('bera', TOKEN)]!.liquidityNote, null);
});

test('a failed coverage lookup never breaks market data', async () => {
  const m = mk(fakeFetch({ '/coins/markets': () => [marketRow('near', 3)] }));
  await m.refreshCoverage(); // fake answers 404 for /onchain/networks
  const r = await m.get([{ network: 'near', contract: null }]);
  assert.equal(r[assetKey('near', null)]!.status, 'ok');
});

test('the reason liquidity is missing says which part of CoinGecko had nothing', async () => {
  const m = mk(fakeFetch({ '/onchain/networks/solana/tokens/multi/': () => ({ data: [] }) }));
  const r = await m.get([{ network: 'sol', contract: '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E' }]);
  assert.equal(r[assetKey('sol', '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E')]!.liquidityNote, 'CoinGecko lists no pool for this token');
});
