import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRows, filterRows, overviewOf, probeAmountUsd, routeCandidates, routeEvidenceFor, sortRows } from '../src/lib/intelligence.ts';
import type { MarketInfo, RouteSlot } from '../src/lib/intelligence.ts';
import { assetKey } from '../../shared/src/wallet-inventory.ts';
import type { InventoryAsset } from '../../shared/src/wallet-inventory.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MEME = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';
const NOW = 1_000_000_000;
const asset = (o: Partial<InventoryAsset>): InventoryAsset => ({
  key: assetKey('sol', null), network: 'sol', contract: null, catalogAssetId: null, source: 'catalog-scan', symbol: null, name: null, decimals: 6,
  amount: '0', amountRaw: null, frozenRaw: 0n, address: 'W', support: 'supported', catalogPriceUsd: null, ...o,
});
const spark = Array.from({ length: 168 }, (_, i) => 1 + (i % 2) * 0.0003);
const info = (key: string, o: Partial<MarketInfo> = {}): MarketInfo => ({
  key, status: 'ok', name: 'USD Coin', symbol: 'USDC', image: null, coingeckoId: 'usd-coin', priceUsd: 1, change24hPct: 0, volume24hUsd: 5e9, marketCapUsd: 3e10,
  liquidityUsd: 5e7, liquidityNote: null, sparkline: spark, observedAt: '2026-12-03T09:00:00Z', stale: false, ...o,
});
const done = (state: 'available' | 'unavailable', at = NOW): RouteSlot => ({
  status: 'done', receivedAt: at,
  result: { assetId: 'a', state, checkedAt: new Date(at).toISOString(), validForSeconds: 120, amountUsd: 100, amountIn: '100', probes: [{ to: { assetId: 'x', symbol: 'USDC', blockchain: 'sol' }, ok: state === 'available', amountOutUsd: 99.4 }] },
});

const usdc = asset({ key: assetKey('sol', USDC), contract: USDC, catalogAssetId: 'sol-usdc', symbol: 'USDC', amount: '500', catalogPriceUsd: 1 });
const meme = asset({ key: assetKey('sol', MEME), contract: MEME, source: 'wallet-discovery', support: 'unsupported', decimals: 9, amount: '1000', amountRaw: 1000n * 10n ** 9n });
const sol = asset({ key: assetKey('sol', null), symbol: 'SOL', decimals: 9, amount: '2', catalogAssetId: 'sol-sol', catalogPriceUsd: 150 });
const market = { [usdc.key]: info(usdc.key), [meme.key]: info(meme.key, { status: 'ok', name: 'Meme Coin', symbol: 'MEME', priceUsd: 0.5, sparkline: null, coingeckoId: null, liquidityUsd: 40_000, volume24hUsd: 90_000, marketCapUsd: null }) };
const rows = (routes: Record<string, RouteSlot> = {}, spendUsd = 100) => buildRows({ inventory: [usdc, meme, sol], market, marketLoading: false, routes, spendUsd, now: NOW });

test('rows: values are exact and prices come from the catalog first, CoinGecko for everything else', () => {
  const r = rows();
  assert.equal(r.find((x) => x.asset === usdc)!.valueUsd, 500);
  assert.equal(r.find((x) => x.asset === meme)!.valueUsd, 500, '1000 x $0.50');
  assert.equal(r.find((x) => x.asset === sol)!.valueUsd, 300);
});

test('an unsupported token is shown with its CoinGecko name, scored on its market, and is never spendable', () => {
  const m = rows().find((x) => x.asset === meme)!;
  assert.equal(m.title, 'Meme Coin');
  assert.equal(m.routeState, 'not_supported');
  assert.equal(m.spend.spendable, false);
  assert.ok(m.spend.marketScore !== null);
  assert.match(m.spend.explanation, /not supported by SpendX/);
  assert.equal(m.spend.components.find((c) => c.key === 'stability')!.score, null, 'no history: not scored, not zero');
});

test('with no market data an unknown token gets a name made from its mint, never an invented symbol', () => {
  const r = buildRows({ inventory: [meme], market: {}, marketLoading: false, routes: {}, spendUsd: 100, now: NOW })[0];
  assert.equal(r.title, 'Unknown token 9n4n…eJ9E');
  assert.equal(r.valueUsd, null);
  assert.equal(r.marketState, 'none');
  assert.equal(buildRows({ inventory: [meme], market: {}, marketLoading: true, routes: {}, spendUsd: 100, now: NOW })[0].marketState, 'loading');
});

test('route evidence: live quote counts, a failed one is not the same as a working one, an old one expires', () => {
  const ok = rows({ [usdc.key]: done('available') }).find((x) => x.asset === usdc)!;
  assert.equal(ok.routeState, 'available');
  assert.equal(ok.spend.spendable, true);
  const bad = rows({ [usdc.key]: done('unavailable') }).find((x) => x.asset === usdc)!;
  assert.equal(bad.spend.spendable, false);
  assert.ok((ok.spend.score as number) > (bad.spend.score as number) + 30);
  const old = routeEvidenceFor('supported', done('available', NOW - 3 * 60_000), NOW);
  assert.deepEqual([old.evidence.state, old.stale], ['not_checked', true]);
  assert.equal(routeEvidenceFor('supported', { status: 'failed', message: 'x' }, NOW).evidence.state, 'unknown');
  assert.equal(routeEvidenceFor('unknown', null, NOW).evidence.state, 'unknown', 'catalog unavailable: support unknown, not "unsupported"');
});

test('spend amount never exceeds what is held; tiny holdings are not quoted', () => {
  assert.equal(probeAmountUsd(500, 100), 100);
  assert.equal(probeAmountUsd(37.9, 100), 37);
  assert.equal(probeAmountUsd(0.4, 100), null);
  assert.equal(probeAmountUsd(null, 100), null);
});

test('filters: network, support, and search by name, symbol or mint', () => {
  const r = rows();
  const f = (o: object) => filterRows(r, { network: 'all', support: 'all', query: '', ...o }).map((x) => x.symbol);
  assert.deepEqual(f({ support: 'supported' }).sort(), ['SOL', 'USDC']);
  assert.deepEqual(f({ support: 'unsupported' }), ['MEME']);
  assert.deepEqual(f({ query: 'meme' }), ['MEME']);
  assert.deepEqual(f({ query: MEME.slice(0, 8) }), ['MEME']);
  assert.deepEqual(f({ query: 'coin' }).sort(), ['MEME', 'USDC'], 'name match');
  assert.deepEqual(f({ network: 'base' }), []);
});

test('sorting by value (ties by name) and by score, with unscored rows last', () => {
  const r = rows({ [usdc.key]: done('available') });
  assert.deepEqual(sortRows(r, 'value').map((x) => x.symbol), ['MEME', 'USDC', 'SOL']); // $500, $500 (tie: Meme Coin before USD Coin), $300
  assert.equal(sortRows(r, 'score')[0].symbol, 'USDC', 'the only asset with a working route and strong market data');
  const unscored = buildRows({ inventory: [meme, usdc], market: { [usdc.key]: info(usdc.key) }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW });
  assert.equal(sortRows(unscored, 'score').at(-1)!.asset, meme, 'an unsupported token with no market data ranks below a measured one');
});

test('overview: counts and the spendable share are about routes that work, not about listings or market quality', () => {
  const o = overviewOf(rows({ [usdc.key]: done('available') }));
  assert.equal(o.discovered, 3);
  assert.equal(o.supported, 2);
  assert.equal(o.withRoute, 1);
  assert.equal(o.totalValueUsd, 1300);
  assert.equal(o.spendableValueUsd, 500);
  assert.equal(o.routePending, 1, 'SOL is supported but its route has not been checked');
  assert.ok(o.score !== null);
  const none = overviewOf(rows());
  assert.equal(none.withRoute, 0);
  assert.equal(none.score, null, 'no confirmed route: no portfolio score, rather than a flattering one');
});

test('only supported, priced, worthwhile holdings get a live route check', () => {
  assert.deepEqual(routeCandidates(rows()).map((x) => x.symbol).sort(), ['SOL', 'USDC']);
});

test('an unlisted token\'s price is only trusted with real liquidity; a spoofed name gets no logo and is marked unverified', () => {
  const fake = info(meme.key, { name: 'USD Coin', symbol: 'USDC', image: 'https://evil.example/usdc.png', coingeckoId: null, priceUsd: 1_000_000, liquidityUsd: 300, sparkline: null });
  const r = buildRows({ inventory: [meme], market: { [meme.key]: fake }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW })[0];
  assert.equal(r.verified, false);
  assert.equal(r.icon, null, 'no borrowed or attacker-chosen logo');
  assert.equal(r.priceIgnored, true);
  assert.equal(r.valueUsd, null, 'a $1,000,000 price on $300 of liquidity is not added to the wallet value');
  const listed = buildRows({ inventory: [meme], market: { [meme.key]: info(meme.key, { coingeckoId: 'real', image: 'https://img/x.png' }) }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW })[0];
  assert.equal(listed.verified, true);
  assert.equal(listed.icon, 'https://img/x.png');
});

test('CoinGecko has nothing, NEAR Intents prices it: partial data, not "no data"; and the price still values the holding', () => {
  const near = asset({ key: assetKey('near', 'wrap.near'), network: 'near', contract: 'wrap.near', symbol: 'wNEAR', decimals: 24, amount: '10', amountRaw: 10n * 10n ** 24n, catalogPriceUsd: 3 });
  const nothing = info(near.key, { status: 'not_found', coingeckoId: null, name: null, symbol: null, priceUsd: null, volume24hUsd: null, marketCapUsd: null, liquidityUsd: null, sparkline: null, change24hPct: null });
  const [row] = buildRows({ inventory: [near], market: { [near.key]: nothing }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW });
  assert.equal(row!.marketState, 'partial');
  assert.equal(row!.priceUsd, 3);
  assert.equal(row!.valueUsd, 30);
  const bare = asset({ key: assetKey('near', 'x.near'), network: 'near', contract: 'x.near', amount: '1', catalogPriceUsd: null });
  const [none] = buildRows({ inventory: [bare], market: { [bare.key]: nothing }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW });
  assert.equal(none!.marketState, 'none');
});

test('CoinGecko unreachable: the NEAR Intents price keeps the row usable; with neither, it is an error', () => {
  const a = asset({ key: assetKey('sol', null), catalogPriceUsd: 150, amount: '2' });
  const down = info(a.key, { status: 'error', priceUsd: null, liquidityUsd: null, volume24hUsd: null, sparkline: null });
  const [row] = buildRows({ inventory: [a], market: { [a.key]: down }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW });
  assert.equal(row!.marketState, 'partial');
  const b = asset({ key: assetKey('sol', MEME), contract: MEME, catalogPriceUsd: null });
  const [err] = buildRows({ inventory: [b], market: { [b.key]: { ...down, key: b.key } }, marketLoading: false, routes: {}, spendUsd: 100, now: NOW });
  assert.equal(err!.marketState, 'error');
});
