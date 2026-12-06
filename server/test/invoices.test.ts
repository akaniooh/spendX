import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoutes } from '../src/api.ts';
import type { ApiResponse } from '../src/api.ts';
import { invoiceRoutes } from '../src/invoice-routes.ts';
import { InvoiceService } from '../src/invoices.ts';
import { MemoryInvoiceRepository } from '../src/repo-invoices-memory.ts';
import { MemoryRepository } from '../src/repo-memory.ts';
import { OneClickError } from '../src/oneclick.ts';
import { PaymentService } from '../src/service.ts';
import type { MarketInfo } from '../src/market-intelligence.ts';
import type { QuoteRequestBody, QuoteResponse, StatusResponse, Token } from '../../shared/src/types.ts';

const USDC_BASE: Token = { assetId: 'nep141:usdc-base', decimals: 6, blockchain: 'base', symbol: 'USDC', contractAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', price: 1 };
const USDC_SOL: Token = { assetId: 'nep141:usdc-sol', decimals: 6, blockchain: 'sol', symbol: 'USDC', contractAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', price: 1 };
const SOL: Token = { assetId: 'nep141:sol.omft.near', decimals: 9, blockchain: 'sol', symbol: 'SOL', price: 150 };
const ETH_BASE: Token = { assetId: 'nep141:eth-base', decimals: 18, blockchain: 'base', symbol: 'ETH', price: 3000 };
const USDC_ETH: Token = { assetId: 'nep141:usdc-eth', decimals: 6, blockchain: 'eth', symbol: 'USDC', contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', price: 1 };
const TOKENS = [USDC_BASE, USDC_SOL, SOL, ETH_BASE, USDC_ETH];
const MERCHANT = '0x85F17Cf997934a597031b2E18a9aB6ebD4B9f6a4';
const PAYER_A = 'BYPsjxa3YuZESQz1dKuBw1QSFCSpecsm8nCQhY5xbU1Z';
const PAYER_B = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PAYER_EVM = '0x1111111111111111111111111111111111111111';
const T0 = Date.parse('2026-12-04T12:00:00Z');
const MIN = 60_000;

function harness(opts: { market?: () => Promise<Record<string, MarketInfo>> } = {}) {
  let clock = T0; let n = 0;
  const statuses = new Map<string, StatusResponse>();
  const repo = new MemoryRepository(); repo.now = () => clock;
  const invoiceRepo = new MemoryInvoiceRepository(() => clock);
  const quotes: QuoteRequestBody[] = [];
  const client = {
    async quote(b: QuoteRequestBody): Promise<QuoteResponse> {
      quotes.push(b);
      if (b.originAsset === 'nep141:usdc-sol' && b.destinationAsset === 'nep141:usdc-sol') throw new OneClickError(400, 'No route', {});
      const out = Number(b.amount) / 1e6;
      const f = ({ 'nep141:sol.omft.near': 1.03, 'nep141:eth-base': 1.02, 'nep141:usdc-eth': 1.004, 'nep141:usdc-sol': 1.001 } as Record<string, number>)[b.originAsset] ?? 1.001;
      return {
        signature: 'sig', quoteRequest: { ...b },
        quote: { depositAddress: b.dry ? undefined : `DEP${++n}`, amountIn: '1000000', amountInFormatted: '1', amountInUsd: String(out * f), minAmountIn: '1', amountOut: b.amount, amountOutFormatted: String(out), amountOutUsd: String(out), minAmountOut: b.amount, deadline: b.deadline, timeEstimate: 20 },
      };
    },
    async status(addr: string): Promise<StatusResponse> { const s = statuses.get(addr); if (!s) throw new OneClickError(404, 'nf', {}); return s; },
    async submitDeposit() {},
  };
  const auth = { secret: 'y'.repeat(32), verifiers: { evm: async ({ signature }: { signature: string }) => signature === 'valid' }, now: () => clock };
  const service = new PaymentService({
    repo, client, catalog: { findToken: async (id) => TOKENS.find((t) => t.assetId === id) },
    verifyQuoteSignature: () => true, slippageBps: 100, deadlineMinutes: 10, linkExpiryMinutes: 30, now: () => clock,
  });
  const catalog = { get: async () => TOKENS };
  const invoices = new InvoiceService({
    invoices: invoiceRepo, repo, service, catalog, market: { get: opts.market ?? (async () => ({})) }, linkExpiryMinutes: 30, now: () => clock, log: () => {},
  });
  const routes = [...buildRoutes({ service, repo, auth, catalog, invoices: invoiceRepo, now: () => clock, log: () => {} }), ...invoiceRoutes({ invoices, auth, now: () => clock, log: () => {} })];
  async function call(method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> {
    for (const r of routes) {
      if (r.method !== method) continue;
      const names: string[] = [];
      const re = new RegExp('^' + r.path.replace(/:([a-z]+)/g, (_m, nm) => { names.push(nm); return '([^/]+)'; }) + '$');
      const m = re.exec(url);
      if (m) return r.handler({ params: Object.fromEntries(names.map((nm, i) => [nm, m[i + 1]])), body, headers });
    }
    throw new Error('no route ' + method + ' ' + url);
  }
  async function login() {
    const c = (await call('POST', '/api/auth/challenge', { address: MERCHANT, family: 'evm' })).body as { challengeToken: string };
    const v = (await call('POST', '/api/auth/verify', { address: MERCHANT, family: 'evm', challengeToken: c.challengeToken, signature: 'valid' })).body as { token: string };
    return { authorization: `Bearer ${v.token}` };
  }
  return { call, login, service, repo, invoiceRepo, quotes, statuses, advance: (ms: number) => { clock += ms; }, now: () => clock };
}
type H = ReturnType<typeof harness>;

async function newInvoice(h: H, over: Record<string, unknown> = {}) {
  const auth = await h.login();
  const r = await h.call('POST', '/api/merchant/invoices', { title: 'Team dinner', amountUsd: '200', destAssetId: USDC_BASE.assetId, recipient: MERCHANT, ...over }, auth);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { auth, slug: (r.body as { invoice: { slug: string } }).invoice.slug, res: r };
}
const pub = async (h: H, slug: string) => ((await h.call('GET', `/api/invoices/${slug}`)).body as { invoice: any }).invoice;

/** The contributor's side, using the same endpoints the page uses: reserve a share, lock a quote, "send" it. */
async function contribute(h: H, slug: string, amountUsd: string, origin: Token, payer: string, family: 'evm' | 'svm' = 'svm') {
  const c = await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd, contributorAddress: payer, contributorFamily: family });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const { requestSlug } = c.body as { requestSlug: string };
  const att = await h.call('POST', `/api/requests/${requestSlug}/attempts`, { originAssetId: origin.assetId, payerAddress: payer });
  assert.equal(att.status, 201, JSON.stringify(att.body));
  const a = att.body as { id: string; deposit: { address: string } };
  return { c, requestSlug, attemptId: a.id, deposit: a.deposit.address, evm: family === 'evm' };
}
const hash = 'aDpHeJ9rfEAAU39xrkfwjWE9NvxzYaygaDpHeJ9rfEAAU39xrkfwjWE9NvxzYaygaDpHeJ9rfEAAU39xrkfwjWE9';
const evmHash = '0x' + 'ab12'.repeat(16);
async function sendAndDeliver(h: H, p: { attemptId: string; deposit: string; evm?: boolean }, deliver = true) {
  await h.call('POST', `/api/attempts/${p.attemptId}/deposit`, { txHash: p.evm ? evmHash : hash });
  h.statuses.set(p.deposit, deliver
    ? { status: 'SUCCESS', updatedAt: 'x', swapDetails: { intentHashes: ['i'], nearTxHashes: ['n'], originChainTxHashes: [], destinationChainTxHashes: [{ hash: '0xdest0000001', explorerUrl: 'https://basescan.org/tx/0xdest0000001' }] } }
    : { status: 'PROCESSING', updatedAt: 'x', swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [] } } as StatusResponse);
  h.advance(5000);
}

test('invoice creation is merchant-only and validated', async () => {
  const h = harness();
  const body = { title: 'Dinner', amountUsd: '200', destAssetId: USDC_BASE.assetId, recipient: MERCHANT };
  assert.equal((await h.call('POST', '/api/merchant/invoices', body)).status, 401);
  const auth = await h.login();
  for (const bad of [{ amountUsd: '0' }, { amountUsd: '12.345' }, { amountUsd: 'abc' }, { title: '' }, { destAssetId: 'nep141:nope' }, { recipient: 'not-an-address' }, { expiresInMinutes: 2 }]) {
    assert.equal((await h.call('POST', '/api/merchant/invoices', { ...body, ...bad }, auth)).status, 400 + ((bad as any).destAssetId ? 0 : 0), JSON.stringify(bad));
  }
  const ok = await h.call('POST', '/api/merchant/invoices', { ...body, expiresInMinutes: 60 }, auth);
  assert.equal(ok.status, 201);
  const inv = (ok.body as any).invoice;
  assert.equal(inv.progress.totalUsd, '200.00');
  assert.equal(inv.status, 'open');
  assert.equal(inv.settlement.symbol, 'USDC');
  assert.ok(inv.slug.length >= 16, 'an unguessable link id');
  const pubView = await pub(h, inv.slug);
  assert.equal(pubView.merchant, undefined, 'the public view carries no merchant-only data');
});

test('the $200 example: four people, different wallets and tokens, funding progress, and completion only after the last one is delivered', async () => {
  const h = harness();
  const { slug, auth } = await newInvoice(h);
  const parts = [
    await contribute(h, slug, '50', SOL, PAYER_A),          // A: SOL on Solana
    await contribute(h, slug, '40', USDC_SOL, PAYER_B),     // B: USDC on Solana
    await contribute(h, slug, '60', ETH_BASE, PAYER_EVM, 'evm'), // C: ETH on Base
  ];
  let v = await pub(h, slug);
  assert.equal(v.progress.confirmedUsd, '0.00', 'reserved shares are not money received');
  assert.equal(v.progress.inProgressUsd, '150.00');
  assert.equal(v.progress.availableUsd, '50.00');
  assert.ok(v.contributions.every((c: any) => c.state === 'reserved'));

  for (const p of parts) await sendAndDeliver(h, p);
  v = await pub(h, slug);
  assert.equal(v.progress.confirmedUsd, '150.00');
  assert.equal(v.progress.outstandingUsd, '50.00');
  assert.equal(v.progress.percent, 75);
  assert.equal(v.status, 'open', 'not completed: $50 is still outstanding');
  assert.equal(v.settled, null);
  assert.deepEqual(v.contributions.map((c: any) => c.source.symbol).sort(), ['ETH', 'SOL', 'USDC']);
  assert.ok(v.contributions.every((c: any) => c.delivery === 'reported'), 'no destination verifier here, so delivery is "reported", never "verified"');

  const d = await contribute(h, slug, '50', USDC_ETH, PAYER_EVM, 'evm');         // D: USDC on Ethereum
  await sendAndDeliver(h, d, false);                                              // in flight: not counted yet
  v = await pub(h, slug);
  assert.equal(v.progress.confirmedUsd, '150.00');
  assert.equal(v.progress.inProgressUsd, '50.00');
  assert.equal(v.status, 'open');
  assert.equal(v.contributions.at(-1).state, 'processing');

  await sendAndDeliver(h, d, true);
  v = await pub(h, slug);
  assert.equal(v.progress.confirmedUsd, '200.00');
  assert.equal(v.status, 'completed');
  assert.deepEqual([v.settled.usd, v.settled.contributions], ['200.00', 4]);
  assert.equal(v.progress.canContribute, false);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '10', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 409);
  assert.equal((await h.call('GET', `/api/merchant/invoices/${slug}`, undefined, auth)).status, 200);
});

test('every contribution is sent straight to the merchant: exact output, the merchant\'s address, the invoice\'s settlement token', async () => {
  const h = harness();
  const { slug } = await newInvoice(h);
  await contribute(h, slug, '50', SOL, PAYER_A);
  const live = h.quotes.filter((q) => !q.dry).at(-1)!;
  assert.equal(live.recipient, MERCHANT);
  assert.equal(live.destinationAsset, USDC_BASE.assetId);
  assert.equal(live.amount, '50000000');
  assert.equal(live.swapType, 'EXACT_OUTPUT');
});

test('nobody can reserve more than what is open, even two at the same instant', async () => {
  const h = harness();
  const { slug } = await newInvoice(h);
  const body = (a: string, addr: string) => ({ amountUsd: a, contributorAddress: addr, contributorFamily: 'svm' });
  const [x, y] = await Promise.all([h.call('POST', `/api/invoices/${slug}/contributions`, body('120', PAYER_A)), h.call('POST', `/api/invoices/${slug}/contributions`, body('120', PAYER_B))]);
  assert.deepEqual([x.status, y.status].sort(), [201, 409]);
  const v = await pub(h, slug);
  assert.equal(v.progress.inProgressUsd, '120.00');
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, body('80.01', PAYER_B))).status, 409);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, body('80', PAYER_B))).status, 201);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, body('0.50', PAYER_B))).status, 409, 'nothing left');
});

test('a failed or refunded contribution frees its share for someone else, and counts for nothing', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { amountUsd: '100' });
  const a = await contribute(h, slug, '100', SOL, PAYER_A);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '10', contributorAddress: PAYER_B, contributorFamily: 'svm' })).status, 409);
  await h.call('POST', `/api/attempts/${a.attemptId}/deposit`, { txHash: hash });
  h.statuses.set(a.deposit!, { status: 'REFUNDED', updatedAt: 'x', swapDetails: { intentHashes: [], nearTxHashes: [], originChainTxHashes: [], destinationChainTxHashes: [], refundedAmount: '1', refundedAmountFormatted: '1' } } as StatusResponse);
  h.advance(5000);
  let v = await pub(h, slug);
  assert.equal(v.contributions[0].state, 'refunded');
  assert.equal(v.progress.confirmedUsd, '0.00');
  assert.equal(v.progress.availableUsd, '100.00');
  assert.equal(v.status, 'open');
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '10', contributorAddress: PAYER_B, contributorFamily: 'svm' })).status, 201);
});

test('an abandoned reservation expires with its payment link and frees the share', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { amountUsd: '100' });
  const c = await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '100', contributorAddress: PAYER_A, contributorFamily: 'svm' });
  assert.equal(c.status, 201);
  assert.equal((await pub(h, slug)).progress.availableUsd, '0.00');
  h.advance(31 * MIN);
  const v = await pub(h, slug);
  assert.equal(v.contributions[0].state, 'expired');
  assert.equal(v.progress.availableUsd, '100.00');
});

test('a mismatched delivery is held for review and never counted as received', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { amountUsd: '50' });
  const p = await contribute(h, slug, '50', SOL, PAYER_A);
  await h.call('POST', `/api/attempts/${p.attemptId}/deposit`, { txHash: hash });
  const att = (await h.repo.listAttempts((await h.repo.getRequestBySlug(p.requestSlug!))!.id))[0];
  await h.repo.updateAttempt(att.id, { state: 'destination_confirmed', verification: 'mismatch' });
  const v = await pub(h, slug);
  assert.equal(v.contributions[0].state, 'needs_review');
  assert.equal(v.progress.confirmedUsd, '0.00');
  assert.equal(v.status, 'open');
});

test('expiry: an invoice that runs out partly funded keeps what was delivered and stops taking more', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { expiresInMinutes: 60 });
  const p = await contribute(h, slug, '50', SOL, PAYER_A);
  await sendAndDeliver(h, p);
  h.advance(61 * MIN);
  const v = await pub(h, slug);
  assert.equal(v.status, 'partially_funded');
  assert.equal(v.progress.confirmedUsd, '50.00');
  assert.equal(v.settled, null, 'never marked completed');
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '10', contributorAddress: PAYER_B, contributorFamily: 'svm' })).status, 409);
  const { slug: s2 } = await newInvoice(h, { expiresInMinutes: 10 });
  h.advance(11 * MIN);
  assert.equal((await pub(h, s2)).status, 'expired');
});

test('a single-payer invoice refuses partial contributions', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { amountUsd: '80', allowGroup: false });
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '40', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 409);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '80', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 201);
});

test('contributions are valued at a recorded price; disagreeing sources and missing prices are refused, never guessed', async () => {
  const cg = (price: number): MarketInfo => ({ key: 'k', status: 'ok', name: 'USDC', symbol: 'USDC', image: null, coingeckoId: 'usd-coin', priceUsd: price, change24hPct: 0, volume24hUsd: 1, marketCapUsd: 1, liquidityUsd: 1, liquidityNote: null, sparkline: null, observedAt: new Date(T0 - 5 * MIN).toISOString(), stale: false });
  const h = harness({ market: async () => ({ 'base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': cg(1.0004) }) });
  const { slug } = await newInvoice(h);
  await contribute(h, slug, '50', SOL, PAYER_A);
  const c = (await pub(h, slug)).contributions[0];
  assert.equal(c.valuation.source, 'coingecko');
  assert.equal(c.valuation.priceUsd, 1.0004);
  assert.equal(c.valuation.at, new Date(T0 - 5 * MIN).toISOString());

  const bad = harness({ market: async () => ({ 'base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': cg(1.5) }) });
  const auth = await bad.login();
  const r = await bad.call('POST', '/api/merchant/invoices', { title: 'x', amountUsd: '10', destAssetId: USDC_BASE.assetId, recipient: MERCHANT }, auth);
  assert.equal(r.status, 503);
  assert.equal((r.body as any).error.code, 'price_mismatch');

  const none = harness();
  const noPrice = { ...USDC_BASE, price: undefined };
  const idx = TOKENS.indexOf(USDC_BASE); TOKENS[idx] = noPrice as Token;
  try {
    const a2 = await none.login();
    assert.equal((await none.call('POST', '/api/merchant/invoices', { title: 'x', amountUsd: '10', destAssetId: USDC_BASE.assetId, recipient: MERCHANT }, a2)).status, 503);
  } finally { TOKENS[idx] = USDC_BASE; }
});

test('incentives: eligibility is checked on the verified source token; rewards are pending obligations, never "paid" until the merchant records a transfer', async () => {
  const h = harness();
  const { slug, auth } = await newInvoice(h, { incentive: { kind: 'percent_discount', percent: '5', eligibleAssetId: USDC_SOL.assetId, minContributionUsd: '20', maxBudgetUsd: '4', expiresInMinutes: 120 } });
  let v = await pub(h, slug);
  assert.equal(v.campaigns.length, 1);
  assert.equal(v.campaigns[0].label, '5% back');
  assert.equal(v.campaigns[0].live, true);
  assert.equal(v.campaigns[0].remainingBudgetUsd, '4.00');

  const sol = await contribute(h, slug, '60', SOL, PAYER_A);          // wrong token: no reward
  const usdc = await contribute(h, slug, '40', USDC_SOL, PAYER_B);    // right token: 5% of $40 = $2.00
  const small = await contribute(h, slug, '10', USDC_SOL, PAYER_B);   // under the $20 minimum
  const usdc2 = await contribute(h, slug, '40', USDC_SOL, PAYER_A);   // $2.00 more: budget $4.00 exactly used
  const usdc3 = await contribute(h, slug, '50', USDC_SOL, PAYER_B);   // would need $2.50: budget gone
  for (const p of [sol, usdc, small, usdc2, usdc3]) { await sendAndDeliver(h, p as any); }
  v = await pub(h, slug);
  const byAmt = (amt: string, n = 0) => v.contributions.filter((c: any) => c.amountUsd === amt)[n];
  assert.equal(byAmt('60.00').reward, null);
  assert.deepEqual(byAmt('40.00', 0).reward, { amountUsd: '2.00', status: 'pending' });
  assert.deepEqual(byAmt('40.00', 1).reward, { amountUsd: '2.00', status: 'pending' });
  assert.equal(byAmt('10.00').reward, null);
  assert.equal(byAmt('50.00').reward, null);
  assert.equal(v.rewards.pendingUsd, '4.00');
  assert.equal(v.rewards.paidUsd, '0.00');
  assert.equal(v.campaigns[0].remainingBudgetUsd, '0.00');
  assert.equal(v.campaigns[0].live, false);
  assert.equal(v.status, 'completed');

  // idempotent: reading again never creates a second reward
  assert.equal((await pub(h, slug)).rewards.pendingUsd, '4.00');

  const mv = ((await h.call('GET', `/api/merchant/invoices/${slug}`, undefined, auth)).body as any).invoice;
  assert.equal(mv.merchant.rewards.length, 2);
  const rid = mv.merchant.rewards[0].id;
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/rewards/${rid}/paid`, { txHash: 'x' }, auth)).status, 400);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/rewards/${rid}/paid`, { txHash: '0xrewardtransfer0001' })).status, 401);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/rewards/${rid}/paid`, { txHash: '0xrewardtransfer0001' }, auth)).status, 200);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/rewards/${rid}/paid`, { txHash: '0xrewardtransfer0001' }, auth)).status, 404, 'cannot be paid twice');
  v = await pub(h, slug);
  assert.deepEqual([v.rewards.pendingUsd, v.rewards.paidUsd], ['2.00', '2.00']);
});

test('an incentive is judged when the contribution began: a slow confirmation keeps it, a contribution made after expiry does not', async () => {
  const h = harness();
  const { slug, auth } = await newInvoice(h);
  const bad = await h.call('POST', `/api/merchant/invoices/${slug}/campaigns`, { kind: 'percent_discount', percent: '60', maxBudgetUsd: '5' }, auth);
  assert.equal(bad.status, 400);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/campaigns`, { kind: 'fixed_cashback', rewardUsd: '3', maxBudgetUsd: '30', expiresInMinutes: 10 }, {})).status, 401);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/campaigns`, { kind: 'fixed_cashback', rewardUsd: '3', maxBudgetUsd: '30', expiresInMinutes: 10 }, auth)).status, 201);
  const early = await contribute(h, slug, '50', SOL, PAYER_A);
  h.advance(11 * MIN);
  const late = await contribute(h, slug, '50', SOL, PAYER_B);
  await sendAndDeliver(h, early);
  await sendAndDeliver(h, late);
  const v = await pub(h, slug);
  assert.deepEqual(v.contributions[0].reward, { amountUsd: '3.00', status: 'pending' });
  assert.equal(v.contributions[1].reward, null);
  assert.equal(v.campaigns[0].live, false);
});

test('the route solver quotes only supported assets, ranks by real quote cost, and labels CoinGecko prices as estimates', async () => {
  const market = async () => ({ 'sol:native': { key: 'sol:native', status: 'ok', name: 'Solana', symbol: 'SOL', image: null, coingeckoId: 'solana', priceUsd: 150, change24hPct: 0, volume24hUsd: 1, marketCapUsd: 1, liquidityUsd: 1, liquidityNote: null, sparkline: null, observedAt: new Date(T0).toISOString(), stale: false } as MarketInfo });
  const h = harness({ market });
  const { slug } = await newInvoice(h);
  const r = await h.call('POST', `/api/invoices/${slug}/routes`, { amountUsd: '50', candidates: [
    { assetId: SOL.assetId, payerAddress: PAYER_A }, { assetId: USDC_ETH.assetId, payerAddress: PAYER_EVM }, { assetId: USDC_SOL.assetId, payerAddress: PAYER_A },
    { assetId: 'nep141:some-unsupported-token', payerAddress: PAYER_A },
  ] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const b = r.body as any;
  assert.equal(b.routes.length, 3, 'the unsupported asset is dropped, not shown as an option');
  assert.ok(!b.routes.some((x: any) => x.assetId.includes('unsupported')));
  assert.equal(b.recommendedAssetId, USDC_SOL.assetId, 'cheapest actual quote wins (USDC on Solana: 0.1% vs 0.4% vs 3%)');
  const costs = b.routes.filter((x: any) => x.ok).map((x: any) => x.quote.estimatedCostUsd);
  assert.deepEqual(costs, [...costs].sort((x: number, y: number) => x - y));
  const sol = b.routes.find((x: any) => x.assetId === SOL.assetId);
  assert.equal(sol.coingecko.priceUsd, 150);
  assert.ok(sol.quote.amountInUsd > 50, 'the quote, not the CoinGecko price, is what is compared');
  assert.match(b.quoteNote, /Dry quotes/);
  assert.ok(h.quotes.every((q) => q.dry), 'the solver never creates a deposit address');
  assert.equal((await h.call('POST', `/api/invoices/${slug}/routes`, { amountUsd: '500', candidates: [{ assetId: SOL.assetId, payerAddress: PAYER_A }] })).status, 409);
});

test('a route that cannot be quoted is reported as unavailable, with its reason', async () => {
  const h = harness();
  const { slug } = await newInvoice(h, { destAssetId: USDC_SOL.assetId, recipient: PAYER_B });
  const r = await h.call('POST', `/api/invoices/${slug}/routes`, { amountUsd: '50', candidates: [{ assetId: USDC_SOL.assetId, payerAddress: PAYER_A }, { assetId: SOL.assetId, payerAddress: PAYER_A }] });
  const routes = (r.body as any).routes;
  assert.equal(routes[0].assetId, SOL.assetId);
  assert.equal(routes[1].ok, false);
  assert.match(routes[1].reason, /No route/);
});

test('contribution requests stay out of the merchant\'s plain payment-link list, and cancelling releases unstarted shares', async () => {
  const h = harness();
  const { slug, auth } = await newInvoice(h);
  await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '30', contributorAddress: PAYER_A, contributorFamily: 'svm' });
  const list = (await h.call('GET', '/api/merchant/requests', undefined, auth)).body as { stats: { total: number } };
  assert.equal(list.stats.total, 0);
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/cancel`, {})).status, 401);
  const c = await h.call('POST', `/api/merchant/invoices/${slug}/cancel`, {}, auth);
  assert.equal(c.status, 200);
  assert.equal((c.body as any).invoice.status, 'cancelled');
  assert.equal((await h.call('POST', `/api/merchant/invoices/${slug}/cancel`, {}, auth)).status, 409);
  assert.equal((await h.call('POST', `/api/invoices/${slug}/contributions`, { amountUsd: '10', contributorAddress: PAYER_B, contributorFamily: 'svm' })).status, 409);
  assert.equal((await pub(h, slug)).contributions[0].state, 'cancelled');
});

test('input is validated and one wallet cannot hoard reservations', async () => {
  const h = harness();
  const { slug } = await newInvoice(h);
  const post = (b: unknown) => h.call('POST', `/api/invoices/${slug}/contributions`, b);
  assert.equal((await post({ amountUsd: '5', contributorAddress: 'nope', contributorFamily: 'svm' })).status, 400);
  assert.equal((await post({ amountUsd: '5', contributorAddress: PAYER_A, contributorFamily: 'bogus' })).status, 400);
  assert.equal((await post({ amountUsd: '-5', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 400);
  assert.equal((await h.call('POST', '/api/invoices/doesnotexist1234/contributions', { amountUsd: '5', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 404);
  for (let i = 0; i < 3; i++) assert.equal((await post({ amountUsd: '5', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 201);
  assert.equal((await post({ amountUsd: '5', contributorAddress: PAYER_A, contributorFamily: 'svm' })).status, 429);
});
