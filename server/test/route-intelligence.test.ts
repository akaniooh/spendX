import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RouteIntelligence, classifyFailure, referenceTargets, routesRoute, sizeProbe } from '../src/route-intelligence.ts';
import { SpendXError } from '../src/domain.ts';
import { OneClickError } from '../src/oneclick.ts';
import type { Token } from '../../shared/src/types.ts';

const SOL_ADDR = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const tok = (assetId: string, blockchain: string, symbol: string, decimals: number, price: number | undefined, contractAddress: string | null = null): Token =>
  ({ assetId, blockchain, symbol, decimals, price, contractAddress });
const catalog: Token[] = [
  tok('sol-sol', 'sol', 'SOL', 9, 150),
  tok('sol-usdc', 'sol', 'USDC', 6, 1, USDC_SOL),
  tok('sol-bonk', 'sol', 'BONK', 5, 0.00002, 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'),
  tok('base-usdc', 'base', 'USDC', 6, 1, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  tok('base-eth', 'base', 'ETH', 18, 3000),
  tok('sol-nopx', 'sol', 'NOPX', 6, undefined, 'So11111111111111111111111111111111111111112'),
];
const preview = (over = {}) => ({ amountInFormatted: '1', amountInUsd: '100', estimatedOutFormatted: '99.5', minOutFormatted: '98.5', amountOutUsd: '99.5', estimatedCostUsd: 0.5, timeEstimateSeconds: 20, slippageBps: 100, ...over });
const ri = (previewSwap: (i: any) => Promise<any>, now = () => 1_000_000) => new RouteIntelligence({ service: { previewSwap }, catalog: { get: async () => catalog }, now });

test('probe size is the USD amount at the catalog price, in the token\'s own decimals', () => {
  assert.equal(sizeProbe(catalog[0], 100), '0.666666667');
  assert.equal(sizeProbe(catalog[2], 100), '5000000.00000'); // BONK: 5 decimals
  assert.equal(sizeProbe(catalog[5], 100), null, 'no price: no probe');
});

test('reference targets stay on the asset\'s network; a USDC holder is probed against another stable; Solana USDC is added cross-chain', () => {
  assert.deepEqual(referenceTargets(catalog[2], catalog).map((t) => t.token.assetId), ['sol-usdc']);
  assert.deepEqual(referenceTargets(catalog[1], catalog).map((t) => t.token.assetId), [], 'USDT is not in this fake catalog');
  const base = referenceTargets(catalog[4], catalog, SOL_ADDR);
  assert.deepEqual(base.map((t) => [t.token.assetId, t.recipient]), [['base-usdc', null], ['sol-usdc', SOL_ADDR]]);
});

test('a working dry quote makes the route available, with the quote\'s own numbers', async () => {
  let seen: any;
  const r = await ri(async (i) => { seen = i; return preview(); }).check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(r.state, 'available');
  assert.equal(r.probes[0].ok, true);
  assert.equal(r.probes[0].estimatedOutFormatted, '99.5');
  assert.equal(r.probes[0].amountOutUsd, 99.5);
  assert.equal(seen.destAssetId, 'sol-usdc');
  assert.equal(seen.recipient, SOL_ADDR, 'the recipient is the wallet\'s own address');
  assert.equal(r.validForSeconds, 120);
  assert.equal(r.checkedAt, new Date(1_000_000).toISOString());
});

test('listed but no route -> unavailable; an upstream failure or a too-small probe -> unknown (no verdict), never "unavailable"', async () => {
  const noRoute = await ri(async () => { throw new SpendXError('route_unavailable', 'No route is available for this pair right now: Failed to get quote', 422); }).check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(noRoute.state, 'unavailable');
  const small = await ri(async () => { throw new SpendXError('route_unavailable', 'No route is available for this pair right now: Amount is too low for bridge, try at least 1.5', 422); }).check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(small.state, 'unknown');
  const down = await ri(async () => { throw new OneClickError(503, 'x', null); }).check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(down.state, 'unknown');
  assert.equal(classifyFailure(new Error('boom')).state, 'unknown');
});

test('any working probe wins: a failed cross-chain probe does not hide a working same-chain route', async () => {
  const r = await ri(async (i) => { if (i.destAssetId === 'sol-usdc') throw new SpendXError('route_unavailable', 'No route', 422); return preview(); })
    .check({ assetId: 'base-eth', payerAddress: '0x1111111111111111111111111111111111111111', amountUsd: 100, solAddress: SOL_ADDR });
  assert.equal(r.state, 'available');
  assert.deepEqual(r.probes.map((p) => p.ok), [true, false]);
});

test('no price or no reference asset: unknown, with the reason, and no quote is requested', async () => {
  let calls = 0;
  const svc = async () => { calls++; return preview(); };
  assert.equal((await ri(svc).check({ assetId: 'sol-nopx', payerAddress: SOL_ADDR, amountUsd: 100 })).state, 'unknown');
  assert.equal((await ri(svc).check({ assetId: 'sol-usdc', payerAddress: SOL_ADDR, amountUsd: 100 })).state, 'unknown');
  assert.equal(calls, 0);
});

test('an asset outside the catalog is refused, never quoted', async () => {
  await assert.rejects(ri(async () => preview()).check({ assetId: 'sol-unknown', payerAddress: SOL_ADDR, amountUsd: 100 }), (e: any) => e.code === 'unknown_asset');
});

test('identical checks are served from a short cache; a later one asks again', async () => {
  let t = 0, calls = 0;
  const x = ri(async () => { calls++; return preview(); }, () => t);
  await x.check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  await x.check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(calls, 1);
  t = 60_000;
  await x.check({ assetId: 'sol-bonk', payerAddress: SOL_ADDR, amountUsd: 100 });
  assert.equal(calls, 2);
});

test('the route validates input and rate limits', async () => {
  const route = routesRoute({ check: async () => ({}) as any }, { limit: 2 });
  const req = (body: unknown) => ({ ip: '9.9.9.9', params: {}, body, headers: {} });
  assert.equal((await route.handler(req({ assetId: 5 }))).status, 400);
  assert.equal((await route.handler(req({ assetId: 'a', payerAddress: 'b', amountUsd: 5_000_000 }))).status, 400);
  assert.equal((await route.handler(req({ assetId: 'a', payerAddress: 'b' }))).status, 429);
});
