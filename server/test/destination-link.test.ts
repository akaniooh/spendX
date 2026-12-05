import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaymentService } from '../src/service.ts';
import { MemoryRepository } from '../src/repo-memory.ts';
import { buildRoutes } from '../src/api.ts';
import type { QuoteRequestBody, QuoteResponse, StatusResponse, Token } from '../../shared/src/types.ts';

const USDC: Token = { assetId: 'nep141:usdc-base', decimals: 6, blockchain: 'base', symbol: 'USDC' };
const SOL: Token = { assetId: 'nep141:sol.omft.near', decimals: 9, blockchain: 'sol', symbol: 'SOL' };
const MERCHANT = '0x85F17Cf997934a597031b2E18a9aB6ebD4B9f6a4';
const PAYER = 'BYPsjxa3YuZESQz1dKuBw1QSFCSpecsm8nCQhY5xbU1Z';
const SOL_TX = '4L4g8133zYFa8WcHiEo5iZXpLWSZap1G4L4g8133zYFa8WcHiEo5iZXpLWSZap1G4L4g8133zYFa8WcHiEo5iZXp';
const DEST_HASH = '0x31f8fc80a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718299edf5d78';

test('API: a destination transaction listed without an explorer link still gets one built from the chain and hash', async () => {
  const repo = new MemoryRepository();
  const client = {
    async quote(b: QuoteRequestBody): Promise<QuoteResponse> {
      return {
        signature: 'sig',
        quoteRequest: { ...b },
        quote: {
          depositAddress: b.dry ? undefined : 'DEPOSIT1', amountIn: b.amount, amountInFormatted: '10', amountInUsd: '10', minAmountIn: b.amount,
          amountOut: '80000000', amountOutFormatted: '80', amountOutUsd: '80', minAmountOut: '79000000', deadline: b.deadline, timeEstimate: 90, refundFee: '10',
        },
      };
    },
    async status(): Promise<StatusResponse> {
      return { status: 'SUCCESS', updatedAt: 'x', swapDetails: { intentHashes: ['i'], nearTxHashes: ['n'], originChainTxHashes: [{ hash: SOL_TX, explorerUrl: 'u' }], destinationChainTxHashes: [{ hash: DEST_HASH, explorerUrl: '' }] } };
    },
    async submitDeposit() {},
  };
  const svc = new PaymentService({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    repo, client: client as any, catalog: { findToken: async (id) => [USDC, SOL].find((t) => t.assetId === id) },
    verifyQuoteSignature: () => true, verifiers: {}, slippageBps: 100, deadlineMinutes: 10, now: () => Date.parse('2026-11-30T12:00:00Z'),
  });
  const routes = buildRoutes({ service: svc, repo, auth: { secret: 'k'.repeat(32), verifiers: {} }, catalog: { get: async () => [SOL, USDC] }, log: () => {} });
  const made = await svc.createSwap({ originAssetId: SOL.assetId, destAssetId: USDC.assetId, amountHuman: '10', payerAddress: PAYER, recipient: MERCHANT });
  await svc.recordDeposit(made.attempt.id, SOL_TX);
  const res = await routes.find((r) => r.method === 'GET' && r.path === '/api/attempts/:id')!.handler({ params: { id: made.attempt.id }, body: undefined, headers: {}, ip: undefined });
  const txs = (res.body as { attempt: { destination: { txs: { explorerUrl: string }[] } } }).attempt.destination.txs;
  assert.equal(txs[0].explorerUrl, `https://basescan.org/tx/${DEST_HASH}`);
});
