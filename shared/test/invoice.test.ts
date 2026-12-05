import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LATE_DEPOSIT_GRACE_MS, bestCampaign, centsToUsd, contributionProblem, deriveContributionState, evaluateCampaign, invoiceProgress, parseUsdToCents, usdToBaseUnits } from '../src/invoice.ts';
import type { AttemptLite, Campaign } from '../src/invoice.ts';

const NOW = 10_000_000_000;
const att = (state: string, o: Partial<AttemptLite> = {}): AttemptLite => ({ state, verification: 'verified', quoteDeadlineMs: NOW + 60_000, hasSourceTx: false, ...o });
const req = (status: 'open' | 'paid' | 'cancelled' = 'open', ageMs = 1000) => ({ status, createdAtMs: NOW - ageMs });
const LINK = 30 * 60_000;

test('money is exact integer cents', () => {
  assert.equal(parseUsdToCents('200'), 20000);
  assert.equal(parseUsdToCents('12.5'), 1250);
  assert.equal(parseUsdToCents('0.07'), 7);
  for (const bad of ['', '0', '-5', '1.234', '1e3', 'abc', '10000001', '1,000']) assert.throws(() => parseUsdToCents(bad), Error, bad);
  assert.equal(centsToUsd(5), '0.05');
  assert.equal(centsToUsd(20000), '200.00');
});

test('USD to token units rounds up, never short; works for 6, 9 and 18 decimals', () => {
  assert.equal(usdToBaseUnits(5000, 6, 1), 50_000_000n);          // $50 of a $1 token
  assert.equal(usdToBaseUnits(5000, 9, 150), 333_333_334n);       // $50 of SOL at $150: 0.3333... rounds up
  assert.equal(usdToBaseUnits(6000, 18, 3000), 20n * 10n ** 18n / 1000n); // $60 of ETH at $3000 = 0.02 exactly
  assert.ok(usdToBaseUnits(1, 6, 1e6) >= 1n);
  assert.throws(() => usdToBaseUnits(100, 6, 0));
  assert.throws(() => usdToBaseUnits(0, 6, 1));
});

test('contribution state comes from the engine\'s attempt, and only a delivered, unmismatched one is confirmed', () => {
  assert.equal(deriveContributionState(req(), [], NOW, LINK), 'reserved');
  assert.equal(deriveContributionState(req('open', LINK + 1), [], NOW, LINK), 'expired');
  assert.equal(deriveContributionState(req('cancelled'), [], NOW, LINK), 'cancelled');
  assert.equal(deriveContributionState(req(), [att('awaiting_payment')], NOW, LINK), 'reserved');
  assert.equal(deriveContributionState(req(), [att('awaiting_payment', { quoteDeadlineMs: NOW - 1 })], NOW, LINK), 'expired');
  assert.equal(deriveContributionState(req(), [att('source_submitted')], NOW, LINK), 'processing');
  assert.equal(deriveContributionState(req('paid'), [att('destination_confirmed')], NOW, LINK), 'confirmed');
  assert.equal(deriveContributionState(req('paid'), [att('destination_confirmed', { verification: 'reported' })], NOW, LINK), 'confirmed');
  assert.equal(deriveContributionState(req('paid'), [att('destination_confirmed', { verification: 'mismatch' })], NOW, LINK), 'needs_review', 'a mismatch is never counted as received');
  assert.equal(deriveContributionState(req(), [att('failed')], NOW, LINK), 'failed');
  assert.equal(deriveContributionState(req(), [att('refunded')], NOW, LINK), 'refunded');
  assert.equal(deriveContributionState(req(), [att('needs_review')], NOW, LINK), 'needs_review');
});

test('an expired attempt that saw a deposit stays "processing" through the late-deposit grace, then expires', () => {
  const a = att('expired', { quoteDeadlineMs: NOW - 1000, hasSourceTx: true });
  assert.equal(deriveContributionState(req(), [a], NOW, LINK), 'processing');
  assert.equal(deriveContributionState(req(), [{ ...a, quoteDeadlineMs: NOW - LATE_DEPOSIT_GRACE_MS - 1 }], NOW, LINK), 'expired');
  assert.equal(deriveContributionState(req(), [{ ...a, hasSourceTx: false }], NOW, LINK), 'expired');
});

test('a retried contribution: a newer failure does not hide an earlier confirmation, and a new live attempt wins over an old failure', () => {
  assert.equal(deriveContributionState(req('paid'), [att('failed'), att('destination_confirmed')], NOW, LINK), 'confirmed');
  assert.equal(deriveContributionState(req(), [att('awaiting_payment'), att('failed')], NOW, LINK), 'reserved');
});

const inv = (o = {}) => ({ totalCents: 20000, status: 'open' as const, expiresAtMs: NOW + 3600_000, ...o });
const c = (amountCents: number, state: any) => ({ amountCents, state });

test('progress: only confirmed money counts; in-flight shares are held, not counted', () => {
  const p = invoiceProgress(inv(), [c(5000, 'confirmed'), c(4000, 'confirmed'), c(6000, 'processing'), c(5000, 'reserved'), c(9999, 'failed'), c(9999, 'expired')], NOW);
  assert.equal(p.confirmedCents, 9000);
  assert.equal(p.heldCents, 11000);
  assert.equal(p.outstandingCents, 11000);
  assert.equal(p.availableCents, 0);
  assert.equal(p.percent, 45);
  assert.equal(p.status, 'open');
  assert.equal(p.canContribute, false, 'nothing is left to take until a held share fails or expires');
  assert.equal(invoiceProgress(inv(), [c(5000, 'confirmed'), c(6000, 'failed')], NOW).availableCents, 15000);
});

test('an invoice is "completed" only when the stored status says so, never just because the total is covered', () => {
  const full = [c(20000, 'confirmed')];
  assert.equal(invoiceProgress(inv(), full, NOW).status, 'open');
  assert.equal(invoiceProgress(inv({ status: 'completed' }), full, NOW).status, 'completed');
  assert.equal(invoiceProgress(inv({ status: 'completed' }), full, NOW).canContribute, false);
});

test('expiry: partially funded keeps what was confirmed; unfunded just expires; cancelled wins', () => {
  const late = { expiresAtMs: NOW - 1 };
  assert.equal(invoiceProgress(inv(late), [c(5000, 'confirmed')], NOW).status, 'partially_funded');
  assert.equal(invoiceProgress(inv(late), [], NOW).status, 'expired');
  assert.equal(invoiceProgress(inv(late), [], NOW).canContribute, false);
  assert.equal(invoiceProgress(inv({ status: 'cancelled' }), [], NOW).status, 'cancelled');
  assert.equal(invoiceProgress(inv({ expiresAtMs: null }), [], NOW).status, 'open');
});

test('overpayment (late deposit after release) is reported, not hidden', () => {
  assert.equal(invoiceProgress(inv(), [c(20000, 'confirmed'), c(3000, 'confirmed')], NOW).overpaidCents, 3000);
});

test('contribution amount rules', () => {
  const base = { availableCents: 15000, totalCents: 20000, allowGroup: true };
  assert.equal(contributionProblem({ ...base, cents: 5000 }), null);
  assert.match(contributionProblem({ ...base, cents: 15001 })!, /Only \$150\.00 is still open/);
  assert.match(contributionProblem({ ...base, cents: 50 })!, /smallest contribution/);
  assert.equal(contributionProblem({ ...base, availableCents: 50, cents: 50 }), null, 'the last cents can always be taken');
  assert.match(contributionProblem({ ...base, availableCents: 0, cents: 100 })!, /fully funded/);
  assert.match(contributionProblem({ ...base, allowGroup: false, cents: 5000 })!, /one payer/);
  assert.equal(contributionProblem({ ...base, allowGroup: false, availableCents: 20000, cents: 20000 }), null);
  assert.ok(contributionProblem({ ...base, cents: 1.5 }));
});

const camp = (o: Partial<Campaign> = {}): Campaign => ({
  id: 'c1', kind: 'percent_discount', rewardBps: 250, rewardCents: null, eligibleAssetId: 'sol-usdc', eligibleBlockchain: 'sol',
  minContributionCents: 2000, maxBudgetCents: 1000, expiresAtMs: NOW + 1000, ...o,
});
const ctx = (o = {}) => ({ sourceAssetId: 'sol-usdc', sourceBlockchain: 'sol', amountCents: 4000, atMs: NOW, usedBudgetCents: 0, ...o });

test('percent reward = basis points of the contribution, rounded down; fixed reward is fixed', () => {
  assert.deepEqual(evaluateCampaign(camp(), ctx()), { eligible: true, rewardCents: 100, reason: null });
  assert.equal(evaluateCampaign(camp(), ctx({ amountCents: 2199 })).rewardCents, 54);
  assert.equal(evaluateCampaign(camp({ kind: 'fixed_cashback', rewardBps: null, rewardCents: 300 }), ctx()).rewardCents, 300);
});

test('eligibility is checked on the verified source asset, network, minimum, expiry and remaining budget', () => {
  assert.equal(evaluateCampaign(camp(), ctx({ sourceAssetId: 'eth-usdc', sourceBlockchain: 'eth' })).eligible, false);
  assert.equal(evaluateCampaign(camp(), ctx({ sourceAssetId: 'sol-bonk' })).eligible, false, 'right network, wrong token');
  assert.match(evaluateCampaign(camp(), ctx({ amountCents: 1999 })).reason!, /at least \$20\.00/);
  assert.match(evaluateCampaign(camp(), ctx({ atMs: NOW + 1001 })).reason!, /ended/);
  assert.match(evaluateCampaign(camp(), ctx({ usedBudgetCents: 950 })).reason!, /budget/);
  assert.equal(evaluateCampaign(camp(), ctx({ usedBudgetCents: 900 })).eligible, true, 'exactly the budget is allowed');
  assert.equal(evaluateCampaign(camp({ eligibleAssetId: null, eligibleBlockchain: null }), ctx({ sourceAssetId: 'x', sourceBlockchain: 'y' })).eligible, true, 'null = any');
  assert.equal(evaluateCampaign(camp({ kind: 'percent_discount', rewardBps: 1 }), ctx({ amountCents: 2000 })).eligible, false, 'rounds to zero');
});

test('the best eligible campaign wins', () => {
  const a = camp({ id: 'a', rewardBps: 100 }), b = camp({ id: 'b', rewardBps: 300 }), cc = camp({ id: 'c', rewardBps: 900, eligibleAssetId: 'other' });
  const best = bestCampaign([a, b, cc], { ...ctx(), usedBudget: () => 0 })!;
  assert.equal(best.campaign.id, 'b');
  assert.equal(bestCampaign([cc], { ...ctx(), usedBudget: () => 0 }), null);
});
