import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bestRewardPreview, campaignText } from '../src/lib/invoice.ts';
import type { InvoiceCampaign } from '../src/lib/invoice.ts';
import { matchRoute } from '../src/lib/route.ts';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const camp = (o: Partial<InvoiceCampaign> = {}): InvoiceCampaign => ({
  id: 'c1', kind: 'percent_discount', label: '5% back', rewardBps: 500, rewardUsd: null, eligibleAssetId: 'sol-usdc', eligibleBlockchain: 'sol',
  minContributionUsd: '20.00', remainingBudgetUsd: '4.00', maxBudgetUsd: '4.00', expiresAt: new Date(NOW + 3600_000).toISOString(), live: true, ...o,
});
const ctx = (o = {}) => ({ sourceAssetId: 'sol-usdc', sourceBlockchain: 'sol', amountCents: 4000, nowMs: NOW, ...o });

test('reward preview mirrors the server rules: token, minimum, budget, expiry; ended offers are never shown', () => {
  assert.equal(bestRewardPreview([camp()], ctx())!.rewardUsd, '2.00');
  assert.equal(bestRewardPreview([camp()], ctx({ sourceAssetId: 'eth-usdc', sourceBlockchain: 'eth' })), null);
  assert.equal(bestRewardPreview([camp()], ctx({ amountCents: 1999 })), null);
  assert.equal(bestRewardPreview([camp({ remainingBudgetUsd: '1.00' })], ctx()), null, 'the offer would exceed what is left of the budget');
  assert.equal(bestRewardPreview([camp({ live: false })], ctx()), null);
  assert.equal(bestRewardPreview([camp({ expiresAt: new Date(NOW - 1).toISOString() })], ctx()), null);
});

test('the best of several offers is shown', () => {
  const a = camp({ id: 'a', rewardBps: 100 }), b = camp({ id: 'b', kind: 'fixed_cashback', rewardBps: null, rewardUsd: '3.00', label: '$3.00 cashback' });
  const r = bestRewardPreview([a, b], ctx())!;
  assert.equal(r.campaign.id, 'b');
  assert.equal(r.rewardUsd, '3.00');
});

test('offer text says what it applies to', () => {
  assert.match(campaignText(camp(), () => 'USDC'), /5% back for paying with USDC on SOL, from \$20\.00/);
  assert.match(campaignText(camp({ eligibleAssetId: null, eligibleBlockchain: null, minContributionUsd: '0.00' })), /any supported token$/);
});

test('invoice routes', () => {
  assert.deepEqual(matchRoute('/invoices'), { name: 'invoices' });
  assert.deepEqual(matchRoute('/invoice/abcDEF123456_-xyz'), { name: 'invoice', slug: 'abcDEF123456_-xyz' });
  assert.equal(matchRoute('/invoice/short').name, 'notfound');
  assert.equal(matchRoute('/invoice/<script>alert(1)</script>').name, 'notfound');
});
