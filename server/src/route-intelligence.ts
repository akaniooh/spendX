import type { Route } from './api.ts';
import { SpendXError } from './domain.ts';
import { OneClickError } from './oneclick.ts';
import type { SwapInput, SwapPreview } from './service.ts';
import type { Token } from '../../shared/src/types.ts';
import { validateAddress } from '../../shared/src/addresses.ts';

// Route intelligence: "does 1Click give a live quote for this asset right now?"
//
// Uses the existing dry-quote path (PaymentService.previewSwap -> POST /v0/quote with dry: true). A dry quote has no deposit
// address and moves no funds; nothing here creates a payment, an attempt or a database row, and the execution flow is untouched.
// Three different facts stay separate: in the catalog (supported), a live quote exists (route available), and a payment succeeded (never claimed here).

export type RouteState = 'available' | 'unavailable' | 'unknown';

export interface RouteProbe {
  to: { assetId: string; symbol: string; blockchain: string };
  ok: boolean;
  /** why a probe failed, in words the page can show */
  reason?: string;
  estimatedOutFormatted?: string;
  minOutFormatted?: string;
  amountOutUsd?: number | null;
  estimatedCostUsd?: number;
  timeEstimateSeconds?: number;
  slippageBps?: number;
}

export interface RouteResult {
  assetId: string;
  state: RouteState;
  checkedAt: string;
  /** a dry quote is only good for a short while: after this the page must treat the result as stale */
  validForSeconds: number;
  amountUsd: number;
  amountIn: string;
  probes: RouteProbe[];
}

export interface RouteServiceLike {
  previewSwap(i: SwapInput): Promise<SwapPreview>;
}

export const QUOTE_VALID_SECONDS = 120;

/** Which assets a held asset is probed against. Same-chain, so the recipient is the wallet's own address and always valid. */
export function referenceTargets(src: Token, catalog: Token[], solAddress?: string): { token: Token; recipient: string | null }[] {
  const sameChain = (sym: string) => catalog.find((t) => t.blockchain === src.blockchain && t.symbol.toUpperCase() === sym && t.assetId !== src.assetId && t.contractAddress);
  const stable = sameChain('USDC') ?? sameChain('USDT');
  const out: { token: Token; recipient: string | null }[] = [];
  if (stable) out.push({ token: stable, recipient: null }); // null = the payer's own address
  // Second probe: USDC on Solana, when a Solana address was given and the asset is not already there (a cross-chain route is a different test).
  if (solAddress && src.blockchain !== 'sol') {
    const sol = catalog.find((t) => t.blockchain === 'sol' && t.symbol.toUpperCase() === 'USDC' && t.contractAddress);
    if (sol) out.push({ token: sol, recipient: solAddress });
  }
  return out;
}

/** Amount of `token` worth `usd`, as a decimal string with at most `token.decimals` places. Null when the token has no price. */
export function sizeProbe(token: Token, usd: number): string | null {
  if (!(usd > 0) || !(typeof token.price === 'number' && token.price > 0)) return null;
  const places = Math.min(token.decimals, 9);
  const n = usd / token.price;
  const s = n.toFixed(places);
  return Number(s) > 0 ? s : null;
}

/** Only an explicit "amount too small" style answer is NOT proof that no route exists. Everything else 4xx from 1Click is a failed quote. */
const BELOW_MINIMUM = /(amount|value).{0,40}(too (low|small)|below|minimum|at least|less than)|minimum.{0,20}amount/i;

export function classifyFailure(e: unknown): { state: RouteState; reason: string } {
  if (e instanceof SpendXError && e.code === 'route_unavailable') {
    if (BELOW_MINIMUM.test(e.message)) return { state: 'unknown', reason: 'The probe amount is below this route\'s minimum, so no verdict' };
    return { state: 'unavailable', reason: e.message.replace(/^No route is available for this pair right now:\s*/, '').slice(0, 160) || 'No route is available right now' };
  }
  if (e instanceof SpendXError) return { state: 'unknown', reason: e.message.slice(0, 160) };
  if (e instanceof OneClickError) return { state: 'unknown', reason: 'NEAR Intents did not answer as expected' };
  return { state: 'unknown', reason: 'The route check could not be completed' };
}

export interface RouteIntelligenceDeps {
  service: RouteServiceLike;
  catalog: { get(): Promise<Token[]> };
  now?: () => number;
  /** how long an identical probe is reused (keeps repeated page views from spending the 1Click quote allowance) */
  cacheMs?: number;
}

export class RouteIntelligence {
  private d: RouteIntelligenceDeps;
  private cache = new Map<string, { at: number; result: RouteResult }>();
  constructor(d: RouteIntelligenceDeps) { this.d = d; }
  private now() { return (this.d.now ?? Date.now)(); }

  async check(input: { assetId: string; payerAddress: string; amountUsd: number; solAddress?: string }): Promise<RouteResult> {
    const t = this.now();
    const catalog = await this.d.catalog.get();
    const src = catalog.find((x) => x.assetId === input.assetId);
    const base = { assetId: input.assetId, checkedAt: new Date(t).toISOString(), validForSeconds: QUOTE_VALID_SECONDS, amountUsd: input.amountUsd };
    if (!src) throw new SpendXError('unknown_asset', 'That asset is not in the NEAR Intents catalog', 404);

    const ck = `${input.assetId}|${input.payerAddress}|${input.amountUsd}|${input.solAddress ?? ''}`;
    const hit = this.cache.get(ck);
    if (hit && t - hit.at < (this.d.cacheMs ?? 45_000)) return hit.result;

    const amount = sizeProbe(src, input.amountUsd);
    if (!amount) {
      return { ...base, amountIn: '0', state: 'unknown', probes: [{ to: { assetId: '', symbol: '', blockchain: src.blockchain }, ok: false, reason: 'No catalog price to size the probe with' }] };
    }
    const targets = referenceTargets(src, catalog, input.solAddress && validateAddress('sol', input.solAddress).status === 'valid' ? input.solAddress : undefined);
    if (targets.length === 0) {
      return { ...base, amountIn: amount, state: 'unknown', probes: [{ to: { assetId: '', symbol: '', blockchain: src.blockchain }, ok: false, reason: 'No reference asset to quote against on this network' }] };
    }

    const probes: RouteProbe[] = [];
    let worst: RouteState = 'unavailable';
    for (const { token, recipient } of targets) {
      const to = { assetId: token.assetId, symbol: token.symbol, blockchain: token.blockchain };
      try {
        const p = await this.d.service.previewSwap({
          originAssetId: src.assetId, destAssetId: token.assetId, amountHuman: amount,
          payerAddress: input.payerAddress, recipient: recipient ?? input.payerAddress, acknowledgeUncheckedAddress: false,
        });
        probes.push({
          to, ok: true, estimatedOutFormatted: p.estimatedOutFormatted, minOutFormatted: p.minOutFormatted,
          amountOutUsd: Number.isFinite(Number(p.amountOutUsd)) ? Number(p.amountOutUsd) : null,
          estimatedCostUsd: p.estimatedCostUsd, timeEstimateSeconds: p.timeEstimateSeconds, slippageBps: p.slippageBps,
        });
      } catch (e) {
        const f = classifyFailure(e);
        probes.push({ to, ok: false, reason: f.reason });
        if (f.state === 'unknown') worst = 'unknown';
      }
    }
    const state: RouteState = probes.some((p) => p.ok) ? 'available' : worst;
    const result: RouteResult = { ...base, amountIn: amount, state, probes };
    this.cache.set(ck, { at: t, result });
    if (this.cache.size > 500) for (const k of [...this.cache.keys()].slice(0, this.cache.size - 500)) this.cache.delete(k);
    return result;
  }
}

/** POST /api/intelligence/routes  { assetId, payerAddress, amountUsd?, solAddress? }  ->  RouteResult. One asset per call; the page spaces its calls. */
export function routesRoute(ri: Pick<RouteIntelligence, 'check'>, o: { limit?: number; windowMs?: number; now?: () => number } = {}): Route {
  const limit = o.limit ?? 40, windowMs = o.windowMs ?? 60_000, now = o.now ?? Date.now;
  const hits = new Map<string, { n: number; reset: number }>();
  const err = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
  return {
    method: 'POST',
    path: '/api/intelligence/routes',
    handler: async (req) => {
      const t = now(), who = req.ip ?? 'unknown';
      let h = hits.get(who);
      if (!h || h.reset <= t) { h = { n: 0, reset: t + windowMs }; hits.set(who, h); }
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      if (++h.n > limit) return err(429, 'rate_limited', 'Too many route checks. Please wait a minute and try again.');
      const b = req.body as Record<string, unknown> | null;
      const amountUsd = b?.amountUsd === undefined ? 100 : b.amountUsd;
      if (!b || typeof b.assetId !== 'string' || b.assetId.length > 300 || typeof b.payerAddress !== 'string' || b.payerAddress.length > 128
        || typeof amountUsd !== 'number' || !Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > 10_000
        || (b.solAddress !== undefined && (typeof b.solAddress !== 'string' || b.solAddress.length > 64))) {
        return err(400, 'invalid_body', 'Send assetId, payerAddress and an amountUsd between 1 and 10000');
      }
      try {
        return { status: 200, body: await ri.check({ assetId: b.assetId, payerAddress: b.payerAddress, amountUsd, solAddress: b.solAddress as string | undefined }) };
      } catch (e) {
        if (e instanceof SpendXError) return err(e.httpStatus, e.code, e.message);
        console.error('Route check failed', e);
        return err(502, 'upstream_error', 'The route check could not be completed. Please try again shortly.');
      }
    },
  };
}
