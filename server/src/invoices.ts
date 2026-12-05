import { randomBytes } from 'node:crypto';
import { validateAddress } from '../../shared/src/addresses.ts';
import { fromBaseUnits } from '../../shared/src/amounts.ts';
import type { WalletFamily } from '../../shared/src/chains.ts';
import {
  bestCampaign, centsToUsd, contributionProblem, deriveContributionState, invoiceProgress, parseUsdToCents, usdToBaseUnits,
} from '../../shared/src/invoice.ts';
import type { AttemptLite, Campaign, ContributionState, Progress } from '../../shared/src/invoice.ts';
import type { Token } from '../../shared/src/types.ts';
import { assetKey, contractOf } from '../../shared/src/wallet-inventory.ts';
import { SpendXError } from './domain.ts';
import type { Attempt, PaymentRequest, Repository } from './domain.ts';
import type { CampaignRecord, Contribution, Invoice, InvoiceRepository, RewardRecord, Settlement } from './invoice-domain.ts';
import type { MarketAssetInput, MarketInfo } from './market-intelligence.ts';
import type { PaymentService, QuotePreview } from './service.ts';

const MAX_ACTIVE_RESERVATIONS_PER_WALLET = 3;
const MAX_ROUTE_CANDIDATES = 12;
const PRICE_MAX_AGE_MS = 2 * 60 * 60_000;
/** CoinGecko and the 1Click catalog must agree on the settlement token's price to within this, or no contribution is created. */
const PRICE_AGREEMENT = 0.10;

export interface InvoiceDeps {
  invoices: InvoiceRepository;
  repo: Repository;
  service: Pick<PaymentService, 'createRequest' | 'previewRoute' | 'refresh' | 'shouldPoll'>;
  catalog: { get(): Promise<Token[]> };
  market: { get(assets: MarketAssetInput[]): Promise<Record<string, MarketInfo>> };
  linkExpiryMinutes: number;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

export interface Priced { priceUsd: number; source: 'coingecko' | 'oneclick-catalog'; at: string }

interface Item {
  c: Contribution;
  req: PaymentRequest | null;
  attempts: Attempt[]; // newest first
  state: ContributionState;
  confirmedAttempt: Attempt | null;
}

export interface Snapshot {
  invoice: Invoice;
  items: Item[];
  campaigns: CampaignRecord[];
  rewards: RewardRecord[];
  committed: Map<string, number>;
  progress: Progress;
  settlement: Settlement | null;
}

const toLite = (a: Attempt): AttemptLite => ({ state: a.state, verification: a.verification, quoteDeadlineMs: Date.parse(a.quoteDeadline), hasSourceTx: !!a.sourceTxHash });
const toCampaign = (c: CampaignRecord): Campaign => ({
  id: c.id, kind: c.kind, rewardBps: c.rewardBps, rewardCents: c.rewardCents, eligibleAssetId: c.eligibleAssetId, eligibleBlockchain: c.eligibleBlockchain,
  minContributionCents: c.minContributionCents, maxBudgetCents: c.maxBudgetCents, expiresAtMs: c.expiresAt ? Date.parse(c.expiresAt) : null,
});
const FAMILY_CHAIN: Partial<Record<WalletFamily, string>> = { evm: 'eth', svm: 'sol', near: 'near' };

export class InvoiceService {
  private d: InvoiceDeps;
  private locks = new Map<string, Promise<unknown>>();
  private lastRefresh = new Map<string, number>();
  constructor(d: InvoiceDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }
  private iso(ms = this.now()) { return new Date(ms).toISOString(); }
  private linkMs() { return this.d.linkExpiryMinutes * 60_000; }

  /** Runs `fn` after any earlier work on the same invoice, so reconciliation and contributions never interleave. */
  private async exclusive<T>(invoiceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(invoiceId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.locks.set(invoiceId, run);
    try { return await run; } finally { if (this.locks.get(invoiceId) === run) this.locks.delete(invoiceId); }
  }

  // ---------- pricing ----------

  /**
   * The settlement token's USD price, used to value contributions. CoinGecko first (recorded with its observation time); the
   * 1Click catalog price is the fallback. If both exist and disagree by more than 10% nothing is created: a wrong price here
   * would shortchange the merchant or overcharge the payer. This is a valuation, never an execution quote.
   */
  async priceSettlement(token: Token): Promise<Priced> {
    const contract = contractOf(token.blockchain, token.assetId, token.contractAddress);
    let cg: number | null = null; let cgAt: string | null = null;
    try {
      const info = (await this.d.market.get([{ network: token.blockchain, contract }]))[assetKey(token.blockchain, contract)];
      const at = info?.observedAt ? Date.parse(info.observedAt) : NaN;
      if (info && info.status === 'ok' && info.priceUsd && info.priceUsd > 0 && Number.isFinite(at) && this.now() - at <= PRICE_MAX_AGE_MS) { cg = info.priceUsd; cgAt = info.observedAt; }
    } catch (e) { this.d.log?.('Price lookup failed', e); }
    const cat = typeof token.price === 'number' && token.price > 0 ? token.price : null;
    if (cg !== null && cat !== null && Math.abs(cg / cat - 1) > PRICE_AGREEMENT) {
      throw new SpendXError('price_mismatch', 'Price sources disagree about the settlement token right now. Please try again in a moment.', 503);
    }
    if (cg !== null && cgAt) return { priceUsd: cg, source: 'coingecko', at: cgAt };
    if (cat !== null) return { priceUsd: cat, source: 'oneclick-catalog', at: token.priceUpdatedAt && !Number.isNaN(Date.parse(token.priceUpdatedAt)) ? this.iso(Date.parse(token.priceUpdatedAt)) : this.iso() };
    throw new SpendXError('no_price', 'No price is available for the settlement token, so contributions cannot be valued right now.', 503);
  }

  // ---------- merchant side ----------

  async createInvoice(s: { address: string; family: WalletFamily }, i: {
    title: string; description?: string; amountUsd: string; destAssetId: string; recipient: string; allowGroup: boolean;
    expiresInMinutes?: number; acknowledgeUncheckedAddress?: boolean;
  }): Promise<Invoice> {
    const title = i.title.trim();
    if (!title || title.length > 140) throw new SpendXError('invalid_title', 'Give the invoice a title of up to 140 characters');
    const description = i.description?.trim() || undefined;
    if (description && description.length > 500) throw new SpendXError('invalid_description', 'The description is limited to 500 characters');
    let totalCents: number;
    try { totalCents = parseUsdToCents(i.amountUsd); } catch (e) { throw new SpendXError('invalid_amount', (e as Error).message); }
    if (i.expiresInMinutes !== undefined && (!Number.isInteger(i.expiresInMinutes) || i.expiresInMinutes < 10 || i.expiresInMinutes > 60 * 24 * 90)) {
      throw new SpendXError('invalid_expiry', 'Expiry must be between 10 minutes and 90 days');
    }
    const token = (await this.d.catalog.get()).find((t) => t.assetId === i.destAssetId);
    if (!token) throw new SpendXError('unknown_asset', 'That settlement asset is not in the NEAR Intents catalog');
    const chk = validateAddress(token.blockchain, i.recipient);
    if (chk.status === 'invalid') throw new SpendXError('invalid_recipient', chk.reason);
    if (chk.status === 'unchecked' && !i.acknowledgeUncheckedAddress) {
      throw new SpendXError('unchecked_recipient', `SpendX cannot validate ${token.blockchain} addresses yet. Confirm the address is correct to continue.`);
    }
    await this.priceSettlement(token); // refuses an invoice that could not be valued
    return this.d.invoices.createInvoice({
      slug: randomBytes(12).toString('base64url'), merchantAddress: s.address, merchantFamily: s.family, title, description, totalCents,
      destAssetId: token.assetId, destBlockchain: token.blockchain, destSymbol: token.symbol, destDecimals: token.decimals,
      recipient: i.recipient, allowGroup: i.allowGroup, expiresAt: i.expiresInMinutes ? this.iso(this.now() + i.expiresInMinutes * 60_000) : null,
    });
  }

  async createCampaign(s: { address: string }, slug: string, i: {
    kind: 'percent_discount' | 'fixed_cashback'; percent?: string; rewardUsd?: string; eligibleAssetId?: string; minContributionUsd?: string;
    maxBudgetUsd: string; expiresInMinutes?: number;
  }): Promise<CampaignRecord> {
    const inv = await this.ownInvoice(s.address, slug);
    if (inv.status !== 'open') throw new SpendXError('invoice_closed', 'This invoice is closed, so incentives can no longer be added', 409);
    let rewardBps: number | null = null; let rewardCents: number | null = null;
    try {
      if (i.kind === 'percent_discount') {
        if (!/^\d{1,2}(\.\d{1,2})?$/.test(i.percent ?? '')) throw new Error('Enter a percentage like 2.5');
        rewardBps = Math.round(Number(i.percent) * 100);
        if (rewardBps < 1 || rewardBps > 5000) throw new Error('A percentage reward must be between 0.01% and 50%');
      } else if (i.kind === 'fixed_cashback') {
        rewardCents = parseUsdToCents(i.rewardUsd ?? '');
        if (rewardCents > inv.totalCents) throw new Error('A cashback cannot be larger than the invoice');
      } else throw new Error('Unknown incentive type');
    } catch (e) { throw new SpendXError('invalid_incentive', (e as Error).message); }
    let minCents = 0; let maxBudget: number;
    try {
      if (i.minContributionUsd && i.minContributionUsd.trim() !== '' && Number(i.minContributionUsd) !== 0) minCents = parseUsdToCents(i.minContributionUsd);
      maxBudget = parseUsdToCents(i.maxBudgetUsd);
    } catch (e) { throw new SpendXError('invalid_incentive', (e as Error).message); }
    if (i.expiresInMinutes !== undefined && (!Number.isInteger(i.expiresInMinutes) || i.expiresInMinutes < 10 || i.expiresInMinutes > 60 * 24 * 90)) throw new SpendXError('invalid_expiry', 'Expiry must be between 10 minutes and 90 days');
    let eligibleAssetId: string | null = null; let eligibleBlockchain: string | null = null;
    if (i.eligibleAssetId) {
      const t = (await this.d.catalog.get()).find((x) => x.assetId === i.eligibleAssetId);
      if (!t) throw new SpendXError('unknown_asset', 'The eligible token is not in the NEAR Intents catalog');
      eligibleAssetId = t.assetId; eligibleBlockchain = t.blockchain;
    }
    return this.d.invoices.createCampaign({
      invoiceId: inv.id, kind: i.kind, rewardBps, rewardCents, eligibleAssetId, eligibleBlockchain, minContributionCents: minCents, maxBudgetCents: maxBudget,
      expiresAt: i.expiresInMinutes ? this.iso(this.now() + i.expiresInMinutes * 60_000) : null,
    });
  }

  private async ownInvoice(address: string, slug: string): Promise<Invoice> {
    const inv = await this.d.invoices.getInvoiceBySlug(slug);
    const same = (a: string, b: string) => a === b || a.toLowerCase() === b.toLowerCase();
    if (!inv || !same(inv.merchantAddress, address)) throw new SpendXError('not_found', 'Invoice not found', 404);
    return inv;
  }

  /** Cancels an open invoice. Payments already on their way still complete and still reach the merchant. */
  async cancelInvoice(s: { address: string }, slug: string): Promise<void> {
    const inv = await this.ownInvoice(s.address, slug);
    await this.exclusive(inv.id, async () => {
      const cur = (await this.d.invoices.getInvoiceById(inv.id))!;
      if (cur.status !== 'open') throw new SpendXError('invoice_closed', cur.status === 'completed' ? 'This invoice is already completed' : 'This invoice is already cancelled', 409);
      await this.d.invoices.setInvoiceStatus(inv.id, 'cancelled');
      // Shares reserved but never started are released now; anything already paying is left to finish.
      for (const c of await this.d.invoices.listContributions(inv.id)) {
        const attempts = await this.d.repo.listAttempts(c.requestId);
        if (attempts.length === 0) await this.d.repo.setRequestStatus(c.requestId, 'cancelled');
      }
    });
  }

  async markRewardPaid(s: { address: string }, slug: string, rewardId: string, txHash: string): Promise<RewardRecord> {
    const inv = await this.ownInvoice(s.address, slug);
    const hash = txHash.trim();
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(hash)) throw new SpendXError('invalid_tx', 'Enter the transaction hash or signature of the reward transfer');
    const r = await this.d.invoices.markRewardPaid(rewardId, inv.id, hash, this.iso());
    if (!r) throw new SpendXError('not_found', 'That reward is not waiting to be paid', 404);
    return r;
  }

  async listForMerchant(s: { address: string }): Promise<Snapshot[]> {
    const list = await this.d.invoices.listInvoicesByMerchant(s.address, 50);
    const out: Snapshot[] = [];
    for (const inv of list) out.push(await this.snapshot(inv));
    return out;
  }

  // ---------- reading and reconciling ----------

  async getBySlug(slug: string): Promise<Snapshot> {
    const inv = await this.d.invoices.getInvoiceBySlug(slug);
    if (!inv) throw new SpendXError('not_found', 'Invoice not found', 404);
    return this.snapshot(inv);
  }

  /**
   * Reads the invoice and brings it up to date with what the payment engine knows: contribution states, freed shares,
   * rewards for newly confirmed contributions, and completion. Safe to call repeatedly; one run at a time per invoice.
   */
  snapshot(inv: Invoice): Promise<Snapshot> {
    return this.exclusive(inv.id, async () => {
      let invoice = (await this.d.invoices.getInvoiceById(inv.id)) ?? inv;
      const contributions = await this.d.invoices.listContributions(invoice.id);
      const items: Item[] = [];
      for (const c of contributions) items.push(await this.loadItem(c));

      // Free (or re-take) shares so the capacity counted by the database matches reality.
      for (const it of items) {
        const holds = it.state === 'reserved' || it.state === 'processing' || it.state === 'needs_review' || it.state === 'confirmed';
        if (it.c.active && !holds) { await this.d.invoices.setContributionActive(it.c.id, false); it.c.active = false; }
        else if (!it.c.active && holds) {
          try { await this.d.invoices.setContributionActive(it.c.id, true); it.c.active = true; }
          catch (e) { if (!(e instanceof SpendXError && e.code === 'invoice_full')) throw e; /* money arrived after its share was reused: it still counts below */ }
        }
      }

      const campaigns = await this.d.invoices.listCampaigns(invoice.id);
      const committed = new Map<string, number>();
      for (const c of campaigns) committed.set(c.id, await this.d.invoices.committedBudget(c.id));
      let rewards = await this.d.invoices.listRewards(invoice.id);
      const rewarded = new Set(rewards.map((r) => r.contributionId));
      for (const it of items) {
        if (it.state !== 'confirmed' || rewarded.has(it.c.id) || !it.confirmedAttempt || campaigns.length === 0) continue;
        const a = it.confirmedAttempt;
        const best = bestCampaign(campaigns.map(toCampaign), {
          sourceAssetId: a.originAssetId, sourceBlockchain: a.originBlockchain, amountCents: it.c.amountCents, atMs: Date.parse(it.c.createdAt),
          usedBudgetCents: 0, usedBudget: (id) => committed.get(id) ?? 0,
        });
        if (!best) continue;
        const { reward, created } = await this.d.invoices.createReward({
          campaignId: best.campaign.id, contributionId: it.c.id, invoiceId: invoice.id, recipientAddress: it.c.contributorAddress,
          amountCents: best.rewardCents, sourceAssetId: a.originAssetId, sourceBlockchain: a.originBlockchain,
        });
        if (created) committed.set(best.campaign.id, (committed.get(best.campaign.id) ?? 0) + reward.amountCents);
        rewards = [...rewards.filter((r) => r.id !== reward.id), reward];
      }

      let progress = this.progressOf(invoice, items);
      let settlement = await this.d.invoices.getSettlement(invoice.id);
      // Completed only when the confirmed (delivered) total reaches the target, never on reserved or in-flight money.
      if (invoice.status === 'open' && progress.confirmedCents >= invoice.totalCents) {
        const at = this.iso();
        await this.d.invoices.setInvoiceStatus(invoice.id, 'completed', at);
        settlement = await this.d.invoices.recordSettlement({
          invoiceId: invoice.id, settledCents: progress.confirmedCents, contributionCount: items.filter((x) => x.state === 'confirmed').length, completedAt: at,
        });
        invoice = { ...invoice, status: 'completed', completedAt: at };
        progress = this.progressOf(invoice, items);
      }
      return { invoice, items, campaigns, rewards, committed, progress, settlement };
    });
  }

  private progressOf(inv: Invoice, items: Item[]): Progress {
    return invoiceProgress({ totalCents: inv.totalCents, status: inv.status, expiresAtMs: inv.expiresAt ? Date.parse(inv.expiresAt) : null }, items.map((x) => ({ amountCents: x.c.amountCents, state: x.state })), this.now());
  }

  private async loadItem(c: Contribution): Promise<Item> {
    const req = await this.d.repo.getRequestById(c.requestId);
    let attempts = (await this.d.repo.listAttempts(c.requestId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const derive = () => deriveContributionState(
      { status: req?.status ?? 'cancelled', createdAtMs: req ? Date.parse(req.createdAt) : 0 }, attempts.map(toLite), this.now(), this.linkMs(),
    );
    let state = derive();
    if (state === 'processing') {
      // Ask NEAR Intents (throttled per attempt) so progress shows without waiting for the background pass.
      for (const a of attempts) {
        if (!this.d.service.shouldPoll(a) || this.now() - (this.lastRefresh.get(a.id) ?? 0) < 4000) continue;
        this.lastRefresh.set(a.id, this.now());
        try { await this.d.service.refresh(a.id); } catch (e) { this.d.log?.('Refresh failed', e); }
      }
      attempts = (await this.d.repo.listAttempts(c.requestId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      state = derive();
    }
    const confirmedAttempt = state === 'confirmed' ? attempts.find((a) => a.state === 'destination_confirmed' && a.verification !== 'mismatch') ?? null : null;
    return { c, req, attempts, state, confirmedAttempt };
  }

  // ---------- contributor side ----------

  async contribute(slug: string, i: { amountUsd: string; contributorAddress: string; contributorFamily: WalletFamily }): Promise<{ contribution: Contribution; requestSlug: string; snapshot: Snapshot }> {
    const inv0 = await this.d.invoices.getInvoiceBySlug(slug);
    if (!inv0) throw new SpendXError('not_found', 'Invoice not found', 404);
    const chain = FAMILY_CHAIN[i.contributorFamily];
    if (!chain) throw new SpendXError('invalid_payer', 'That wallet type cannot contribute to an invoice');
    const chk = validateAddress(chain, i.contributorAddress);
    if (chk.status === 'invalid') throw new SpendXError('invalid_payer', `Your wallet address is not valid: ${chk.reason}`);
    let cents: number;
    try { cents = parseUsdToCents(i.amountUsd); } catch (e) { throw new SpendXError('invalid_amount', (e as Error).message); }

    const snap = await this.snapshot(inv0);
    if (!snap.progress.canContribute) {
      const why = snap.progress.status === 'completed' ? 'This invoice has been paid in full' : snap.progress.status === 'cancelled' ? 'This invoice was cancelled'
        : snap.progress.status === 'open' ? 'This invoice is fully funded or its remaining balance is already being paid' : 'This invoice has expired';
      throw new SpendXError('invoice_closed', why, 409);
    }
    const problem = contributionProblem({ cents, availableCents: snap.progress.availableCents, totalCents: inv0.totalCents, allowGroup: inv0.allowGroup });
    if (problem) throw new SpendXError('invalid_amount', problem, 409);
    const mine = snap.items.filter((x) => x.state === 'reserved' && x.c.contributorAddress === i.contributorAddress).length;
    if (mine >= MAX_ACTIVE_RESERVATIONS_PER_WALLET) throw new SpendXError('too_many_reservations', 'You already have several unfinished contributions on this invoice. Finish or let them expire first.', 429);

    const token = (await this.d.catalog.get()).find((t) => t.assetId === inv0.destAssetId);
    if (!token) throw new SpendXError('unknown_asset', 'The settlement asset is no longer in the NEAR Intents catalog', 409);
    const price = await this.priceSettlement(token);
    const destAmount = usdToBaseUnits(cents, token.decimals, price.priceUsd);

    // The share is a normal exact-output payment to the merchant. Created first, so a failure leaves nothing reserved.
    const request = await this.d.service.createRequest({
      merchantAddress: inv0.merchantAddress, merchantFamily: inv0.merchantFamily, destAssetId: inv0.destAssetId,
      amountHuman: fromBaseUnits(destAmount, token.decimals), recipient: inv0.recipient, description: `Group invoice: ${inv0.title}`.slice(0, 140),
      acknowledgeUncheckedAddress: true, // the merchant already confirmed this address when creating the invoice
    });
    try {
      const contribution = await this.d.invoices.addContribution({
        invoiceId: inv0.id, requestId: request.id, contributorAddress: i.contributorAddress, contributorFamily: i.contributorFamily, amountCents: cents,
        destAmount, priceUsd: price.priceUsd, priceSource: price.source, priceAt: price.at, active: true,
      });
      return { contribution, requestSlug: request.slug, snapshot: await this.snapshot(inv0) };
    } catch (e) {
      await this.d.repo.setRequestStatus(request.id, 'cancelled'); // lost the race for the last dollars: leave nothing behind
      throw e;
    }
  }

  /**
   * The Universal Payment Solver: for each asset the contributor could pay with, ask NEAR Intents for a real (dry) quote to
   * deliver this contribution, and rank what comes back by estimated cost. Only assets in the 1Click catalog are ever quoted
   * or returned. CoinGecko prices are attached for comparison and are labelled as estimates, never used as the quote.
   */
  async solveRoutes(slug: string, i: { amountUsd: string; candidates: { assetId: string; payerAddress: string }[] }) {
    const inv = await this.d.invoices.getInvoiceBySlug(slug);
    if (!inv) throw new SpendXError('not_found', 'Invoice not found', 404);
    let cents: number;
    try { cents = parseUsdToCents(i.amountUsd); } catch (e) { throw new SpendXError('invalid_amount', (e as Error).message); }
    const snap = await this.snapshot(inv);
    if (!snap.progress.canContribute) throw new SpendXError('invoice_closed', 'This invoice is not accepting contributions', 409);
    const problem = contributionProblem({ cents, availableCents: snap.progress.availableCents, totalCents: inv.totalCents, allowGroup: inv.allowGroup });
    if (problem) throw new SpendXError('invalid_amount', problem, 409);

    const catalog = await this.d.catalog.get();
    const dest = catalog.find((t) => t.assetId === inv.destAssetId);
    if (!dest) throw new SpendXError('unknown_asset', 'The settlement asset is no longer in the NEAR Intents catalog', 409);
    const price = await this.priceSettlement(dest);
    const amountOut = usdToBaseUnits(cents, dest.decimals, price.priceUsd);

    const seen = new Set<string>();
    const cands: { token: Token; payer: string }[] = [];
    for (const c of i.candidates.slice(0, 40)) {
      const key = `${c.assetId}|${c.payerAddress}`;
      const token = catalog.find((t) => t.assetId === c.assetId);
      if (!token || seen.has(key)) continue; // an asset SpendX cannot route is never offered
      seen.add(key);
      cands.push({ token, payer: c.payerAddress });
      if (cands.length >= MAX_ROUTE_CANDIDATES) break;
    }

    let market: Record<string, MarketInfo> = {};
    try { market = await this.d.market.get(cands.map((c) => ({ network: c.token.blockchain, contract: contractOf(c.token.blockchain, c.token.assetId, c.token.contractAddress) }))); }
    catch (e) { this.d.log?.('Market lookup failed', e); }

    const results: { token: Token; preview: QuotePreview | null; reason: string | null }[] = [];
    let next = 0;
    const worker = async () => {
      for (;;) {
        const c = cands[next++];
        if (!c) return;
        try {
          const preview = await this.d.service.previewRoute({ originAssetId: c.token.assetId, payerAddress: c.payer, destAssetId: dest.assetId, amountOut, recipient: inv.recipient });
          results.push({ token: c.token, preview, reason: null });
        } catch (e) {
          results.push({ token: c.token, preview: null, reason: e instanceof SpendXError ? e.message : 'No quote could be obtained right now' });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    const rows = results.map((r) => {
      const m = market[assetKey(r.token.blockchain, contractOf(r.token.blockchain, r.token.assetId, r.token.contractAddress))];
      const cg = m && m.status === 'ok' && m.priceUsd ? { priceUsd: m.priceUsd, observedAt: m.observedAt, valueUsd: r.preview ? Number(r.preview.amountInFormatted) * m.priceUsd : null } : null;
      return {
        assetId: r.token.assetId, symbol: r.token.symbol, blockchain: r.token.blockchain, decimals: r.token.decimals, ok: !!r.preview, reason: r.reason,
        quote: r.preview ? { amountInFormatted: r.preview.amountInFormatted, amountInUsd: Number(r.preview.amountInUsd), estimatedCostUsd: r.preview.estimatedCostUsd, timeEstimateSeconds: r.preview.timeEstimateSeconds, spendxFee: r.preview.spendxFee ?? null } : null,
        coingecko: cg, // a market valuation for comparison, not an execution quote
      };
    }).sort((a, b) => (a.ok === b.ok ? (a.quote?.estimatedCostUsd ?? 0) - (b.quote?.estimatedCostUsd ?? 0) || (a.quote?.amountInUsd ?? 0) - (b.quote?.amountInUsd ?? 0) : a.ok ? -1 : 1));
    const best = rows.find((r) => r.ok);
    return {
      amountUsd: centsToUsd(cents), settlementAmountFormatted: fromBaseUnits(amountOut, dest.decimals), settlementSymbol: dest.symbol,
      valuation: { priceUsd: price.priceUsd, source: price.source, at: price.at },
      recommendedAssetId: best?.assetId ?? null, routes: rows, quotedAt: this.iso(), quoteNote: 'Dry quotes: they show what each route would cost now. The final quote is locked when you continue.',
    };
  }

  // ---------- views ----------

  view(snap: Snapshot, opts: { forMerchant?: boolean } = {}) {
    const inv = snap.invoice; const p = snap.progress;
    const rewardByContribution = new Map(snap.rewards.map((r) => [r.contributionId, r]));
    const label = (c: CampaignRecord) => (c.kind === 'percent_discount' ? `${(c.rewardBps! / 100).toString()}% back` : `$${centsToUsd(c.rewardCents!)} cashback`);
    const campaigns = snap.campaigns.map((c) => {
      const remaining = Math.max(0, c.maxBudgetCents - (snap.committed.get(c.id) ?? 0));
      const live = (!c.expiresAt || Date.parse(c.expiresAt) > this.now()) && remaining > 0 && inv.status === 'open';
      return {
        id: c.id, kind: c.kind, label: label(c), rewardBps: c.rewardBps, rewardUsd: c.rewardCents === null ? null : centsToUsd(c.rewardCents),
        eligibleAssetId: c.eligibleAssetId, eligibleBlockchain: c.eligibleBlockchain, minContributionUsd: centsToUsd(c.minContributionCents),
        remainingBudgetUsd: centsToUsd(remaining), maxBudgetUsd: centsToUsd(c.maxBudgetCents), expiresAt: c.expiresAt, live,
      };
    });
    const pending = snap.rewards.filter((r) => r.status === 'pending').reduce((s, r) => s + r.amountCents, 0);
    const paid = snap.rewards.filter((r) => r.status === 'paid').reduce((s, r) => s + r.amountCents, 0);
    const base = {
      slug: inv.slug, title: inv.title, description: inv.description ?? null, currency: 'USD' as const,
      status: p.status, allowGroup: inv.allowGroup, expiresAt: inv.expiresAt, createdAt: inv.createdAt, completedAt: inv.completedAt ?? null,
      merchantAddress: inv.merchantAddress,
      settlement: { assetId: inv.destAssetId, symbol: inv.destSymbol, blockchain: inv.destBlockchain, decimals: inv.destDecimals, recipient: inv.recipient },
      progress: {
        totalUsd: centsToUsd(p.totalCents), confirmedUsd: centsToUsd(p.confirmedCents), outstandingUsd: centsToUsd(p.outstandingCents), inProgressUsd: centsToUsd(p.heldCents),
        availableUsd: centsToUsd(p.availableCents), overpaidUsd: centsToUsd(p.overpaidCents), percent: p.percent, canContribute: p.canContribute,
      },
      settled: snap.settlement ? { usd: centsToUsd(snap.settlement.settledCents), contributions: snap.settlement.contributionCount, at: snap.settlement.completedAt } : null,
      contributions: snap.items.map((it) => {
        const a = it.confirmedAttempt ?? it.attempts[0] ?? null;
        const rw = rewardByContribution.get(it.c.id);
        return {
          id: it.c.id, contributor: it.c.contributorAddress, amountUsd: centsToUsd(it.c.amountCents), state: it.state, createdAt: it.c.createdAt,
          source: a ? { assetId: a.originAssetId, symbol: a.originSymbol, blockchain: a.originBlockchain, amountFormatted: fromBaseUnits(a.amountIn, a.originDecimals), txHash: a.sourceTxHash ?? null } : null,
          // 'verified' = SpendX checked the destination chain itself; 'reported' = NEAR Intents' report only.
          delivery: it.state === 'confirmed' ? a?.verification ?? null : null,
          valuation: { priceUsd: it.c.priceUsd, source: it.c.priceSource, at: it.c.priceAt },
          reward: rw ? { amountUsd: centsToUsd(rw.amountCents), status: rw.status } : null,
        };
      }),
      campaigns,
      rewards: { pendingUsd: centsToUsd(pending), paidUsd: centsToUsd(paid), note: 'Rewards are recorded as amounts the merchant owes. SpendX does not hold or send them. "Paid" appears only when the merchant records a transfer.' },
    };
    if (!opts.forMerchant) return base;
    return {
      ...base,
      merchant: {
        rewards: snap.rewards.map((r) => ({ id: r.id, contributionId: r.contributionId, recipient: r.recipientAddress, amountUsd: centsToUsd(r.amountCents), status: r.status, paidTxHash: r.paidTxHash ?? null, campaignId: r.campaignId })),
      },
    };
  }
}
