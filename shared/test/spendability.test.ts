import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPENDABILITY_CONFIG, dailyVolatility, portfolioSpendability, scoreAsset, suggestActions } from '../src/spendability.ts';
import type { MarketMetrics } from '../src/spendability.ts';

const flat = (n: number, p = 1) => Array.from({ length: n }, () => p);
const wobble = (n: number, amp: number) => Array.from({ length: n }, (_, i) => 1 + (i % 2 === 0 ? amp : -amp));
const market = (o: Partial<MarketMetrics> = {}): MarketMetrics => ({
  priceUsd: 1, change24hPct: 0, volume24hUsd: 50_000_000, marketCapUsd: 1e10, liquidityUsd: 1_000_000, sparkline: wobble(168, 0.0002), observedAt: '2026-12-03T10:00:00Z', ...o,
});

test('weights are configured in one place and add up to 1', () => {
  const w = SPENDABILITY_CONFIG.weights;
  assert.ok(Math.abs(w.route + w.conversion + w.liquidity + w.stability + w.activity - 1) < 1e-9);
});

test('volatility: flat is zero, too little history is unavailable, broken series are refused', () => {
  assert.equal(dailyVolatility(flat(168)), 0);
  assert.equal(dailyVolatility(flat(10)), null);
  assert.equal(dailyVolatility(null), null);
  assert.equal(dailyVolatility([...flat(100), -1, ...flat(100)]), null);
  assert.ok((dailyVolatility(wobble(168, 0.05)) as number) > (dailyVolatility(wobble(168, 0.005)) as number));
});

test('a stable, liquid asset with a working route scores high with full confidence', () => {
  const s = scoreAsset({ market: market(), route: { state: 'available', estimatedOutUsd: 99.4, amountUsd: 100 } });
  assert.ok((s.score as number) > 90, String(s.score));
  assert.equal(s.confidence, 'high');
  assert.equal(s.coverage, 1);
  assert.equal(s.spendable, true);
  assert.match(s.explanation, /a SpendX route works right now/);
});

test('excellent market but no SpendX route: not spendable, market score stays visible and separate', () => {
  const s = scoreAsset({ market: market(), route: { state: 'not_supported' } });
  assert.equal(s.spendable, false);
  assert.ok((s.marketScore as number) > 90);
  assert.ok((s.score as number) <= 65 && (s.score as number) < (s.marketScore as number) - 30, 'the route component is 0 and weighs 35%');
  assert.match(s.explanation, /Good .*but it is not supported by SpendX/);
});

test('listed-but-failed route scores differently from a working quote', () => {
  const ok = scoreAsset({ market: market(), route: { state: 'available' } });
  const bad = scoreAsset({ market: market(), route: { state: 'unavailable' } });
  assert.ok((ok.score as number) - (bad.score as number) >= 35);
  assert.equal(bad.spendable, false);
});

test('missing data is never silently 0 or 100: components are unavailable and weights renormalise', () => {
  const s = scoreAsset({ market: market({ liquidityUsd: null, sparkline: null }), route: { state: 'available' } });
  const by = Object.fromEntries(s.components.map((c) => [c.key, c.score]));
  assert.equal(by.liquidity, null);
  assert.equal(by.stability, null);
  assert.ok(Math.abs(s.coverage - (0.35 + 0.15)) < 1e-9);
  assert.equal(s.confidence, 'low'); // 50% of the weights measured is under the medium threshold
  assert.match(s.explanation, /Not measured: conversion cost, liquidity and price stability/);
  // route 100 (w .35) and activity 100 (w .15): renormalised average is 100, not dragged down by the missing parts
  assert.equal(s.score, 100);
});

test('route not checked yet is unmeasured, not a failure', () => {
  const s = scoreAsset({ market: market(), route: { state: 'not_checked' } });
  assert.equal(s.components.find((c) => c.key === 'route')!.score, null);
  assert.equal(s.spendable, false);
  assert.match(s.explanation, /not been checked yet/);
});

test('no data at all gives no score, not zero', () => {
  const s = scoreAsset({ market: null, route: { state: 'unknown' } });
  assert.equal(s.score, null);
  assert.equal(s.marketScore, null);
  assert.equal(s.confidence, 'none');
});

test('liquidity is judged against the amount to spend', () => {
  const small = scoreAsset({ market: market({ liquidityUsd: 5_000 }), route: { state: 'available' }, spendUsd: 100 });
  const big = scoreAsset({ market: market({ liquidityUsd: 5_000 }), route: { state: 'available' }, spendUsd: 2_000 });
  const lq = (x: typeof small) => x.components.find((c) => c.key === 'liquidity')!.score as number;
  assert.ok(lq(small) > lq(big));
  assert.equal(lq(big), 0); // 2.5x the spend is under the 10x floor
});

test('volume far above market cap is capped and said so', () => {
  const s = scoreAsset({ market: market({ volume24hUsd: 50_000_000, marketCapUsd: 1_000_000 }), route: { state: 'available' } });
  const a = s.components.find((c) => c.key === 'activity')!;
  assert.equal(a.score, SPENDABILITY_CONFIG.activity.washCap);
  assert.match(a.detail, /unreliable/);
});

test('portfolio score: only spendable assets with enough data count, by value; unsupported assets never do', () => {
  const good = scoreAsset({ market: market(), route: { state: 'available' } });
  const unsupported = scoreAsset({ market: market(), route: { state: 'not_supported' } });
  const thin = scoreAsset({ market: market({ liquidityUsd: null, sparkline: null, volume24hUsd: null }), route: { state: 'available' } });
  const p = portfolioSpendability([
    { valueUsd: 300, spendability: good },
    { valueUsd: 600, spendability: unsupported },
    { valueUsd: 100, spendability: thin },
    { valueUsd: null, spendability: good },
  ]);
  assert.equal(p.totalValueUsd, 1000);
  assert.equal(p.spendableValueUsd, 400);
  assert.equal(p.spendableShare, 0.4);
  assert.equal(p.scoredValueUsd, 300, 'the thin-data asset is spendable but too little is measured to score');
  assert.equal(p.score, good.score);
  assert.equal(p.unpricedCount, 1);
  assert.equal(portfolioSpendability([{ valueUsd: 50, spendability: unsupported }]).score, null);
});

test('conversion efficiency comes from the live quote: a cheap quote beats an expensive one, and no quote means not measured', () => {
  const conv = (r: Parameters<typeof scoreAsset>[0]['route']) => scoreAsset({ market: market(), route: r }).components.find((c) => c.key === 'conversion')!;
  assert.equal(conv({ state: 'available', amountUsd: 100, estimatedOutUsd: 99.7 }).score, 100, '0.3% cost is under the best threshold');
  assert.equal(conv({ state: 'available', amountUsd: 100, estimatedOutUsd: 90 }).score, 0, '10% cost');
  const mid = conv({ state: 'available', amountUsd: 100, estimatedOutUsd: 97.5 }).score as number;
  assert.ok(mid > 0 && mid < 100);
  assert.equal(conv({ state: 'available' }).score, null);
  assert.equal(conv({ state: 'not_supported' }).score, null);
  assert.match(conv({ state: 'available', amountUsd: 100, estimatedOutUsd: 97.5 }).detail, /2\.50%/);
});

test('with a working route but no amounts the missing conversion cost counts against coverage; without a route it is not expected', () => {
  assert.ok(scoreAsset({ market: market(), route: { state: 'available' } }).coverage < 1);
  assert.equal(scoreAsset({ market: market(), route: { state: 'not_supported' } }).coverage, 1 - 0, 'every expected part is measured');
});

test('suggested actions only state measured facts, largest holdings first, and skip dust', () => {
  const good = scoreAsset({ market: market(), route: { state: 'available', amountUsd: 100, estimatedOutUsd: 99.7 } });
  const nope = scoreAsset({ market: market(), route: { state: 'not_supported' } });
  const failed = scoreAsset({ market: market(), route: { state: 'unavailable' } });
  const wild = scoreAsset({ market: market({ sparkline: wobble(168, 0.06) }), route: { state: 'available', amountUsd: 100, estimatedOutUsd: 99.7 } });
  const a = suggestActions([
    { title: 'USDC', valueUsd: 100, support: 'supported', spendability: good, routeState: 'available' },
    { title: 'MEME', valueUsd: 900, support: 'unsupported', spendability: nope, routeState: 'not_supported' },
    { title: 'FOO', valueUsd: 300, support: 'supported', spendability: failed, routeState: 'unavailable' },
    { title: 'WILD', valueUsd: 200, support: 'supported', spendability: wild, routeState: 'available' },
    { title: 'DUST', valueUsd: 0.2, support: 'unsupported', spendability: nope, routeState: 'not_supported' },
  ]);
  assert.deepEqual(a.map((x) => x.kind), ['unsupported', 'no_route', 'volatile', 'concentration']);
  assert.match(a[0].text, /MEME \(\$900\) is not supported by SpendX/);
  assert.ok(!a.some((x) => x.text.includes('DUST')));
  assert.deepEqual(suggestActions([{ title: 'USDC', valueUsd: 100, support: 'supported', spendability: good, routeState: 'available' }]), []);
});

test('no CoinGecko pool data: a live NEAR Intents quote stands in for liquidity, capped, and never counts as market-only', () => {
  const route = { state: 'available' as const, estimatedOutUsd: 99.6, amountUsd: 100 };
  const withPools = scoreAsset({ market: market(), route, spendUsd: 100 });
  const noPools = scoreAsset({ market: market({ liquidityUsd: null, liquidityNote: "CoinGecko's on-chain pool data does not cover NEAR" }), route, spendUsd: 100 });
  const liq = noPools.components.find((c) => c.key === 'liquidity')!;
  assert.equal(liq.source, 'nearintents');
  assert.equal(liq.score, SPENDABILITY_CONFIG.liquidity.quoteDepthCap);
  assert.match(liq.detail, /does not cover NEAR/);
  assert.match(liq.detail, /live NEAR Intents quote/);
  assert.equal(withPools.components.find((c) => c.key === 'liquidity')!.source, 'coingecko');
  // the market-only score is CoinGecko's alone, so it equals the score without any liquidity at all
  const noLiquidityAtAll = scoreAsset({ market: market({ liquidityUsd: null }), route: { state: 'unknown' }, spendUsd: 100 });
  assert.equal(noPools.marketScore, noLiquidityAtAll.marketScore);
});

test('no pool data and no working quote: liquidity stays unmeasured instead of guessed', () => {
  const s = scoreAsset({ market: market({ liquidityUsd: null }), route: { state: 'unavailable' }, spendUsd: 100 });
  assert.equal(s.components.find((c) => c.key === 'liquidity')!.score, null);
  const costly = scoreAsset({ market: market({ liquidityUsd: null }), route: { state: 'available', estimatedOutUsd: 90, amountUsd: 100 }, spendUsd: 100 });
  assert.equal(costly.components.find((c) => c.key === 'liquidity')!.score, 0);
});
