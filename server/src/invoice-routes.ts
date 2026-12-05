import type { WalletFamily } from '../../shared/src/chains.ts';
import { requireSession } from './auth.ts';
import type { AuthDeps } from './auth.ts';
import type { ApiRequest, ApiResponse, Route } from './api.ts';
import { SpendXError } from './domain.ts';
import type { InvoiceService } from './invoices.ts';
import { OneClickError } from './oneclick.ts';

export interface InvoiceRouteDeps {
  invoices: InvoiceService;
  auth: AuthDeps;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

function obj(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SpendXError('invalid_body', 'Request body must be a JSON object');
  return body as Record<string, unknown>;
}
function str(o: Record<string, unknown>, k: string, max = 300, optional = false): string {
  const v = o[k];
  if (v === undefined || v === null || v === '') {
    if (optional) return '';
    throw new SpendXError('invalid_body', `Missing field: ${k}`);
  }
  if (typeof v !== 'string' || v.length > max) throw new SpendXError('invalid_body', `Invalid field: ${k}`);
  return v;
}
function int(o: Record<string, unknown>, k: string): number | undefined {
  const v = o[k];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new SpendXError('invalid_body', `Invalid field: ${k}`);
  return v;
}
function family(v: string): WalletFamily {
  if (v === 'evm' || v === 'svm' || v === 'near') return v;
  throw new SpendXError('invalid_body', 'Unsupported wallet family');
}
const incentiveBody = (b: Record<string, unknown>) => {
  const kind = str(b, 'kind', 30);
  if (kind !== 'percent_discount' && kind !== 'fixed_cashback') throw new SpendXError('invalid_body', 'Invalid field: kind');
  return {
    kind: kind as 'percent_discount' | 'fixed_cashback', percent: str(b, 'percent', 10, true) || undefined, rewardUsd: str(b, 'rewardUsd', 20, true) || undefined,
    eligibleAssetId: str(b, 'eligibleAssetId', 300, true) || undefined, minContributionUsd: str(b, 'minContributionUsd', 20, true) || undefined,
    maxBudgetUsd: str(b, 'maxBudgetUsd', 20), expiresInMinutes: int(b, 'expiresInMinutes'),
  };
};

export function invoiceRoutes(d: InvoiceRouteDeps): Route[] {
  const now = d.now ?? Date.now;
  const log = d.log ?? ((m: string, e?: unknown) => console.error(m, e));
  const hits = new Map<string, { n: number; reset: number }>();
  const throttle = (req: ApiRequest, limit: number, scope: string) => {
    const t = now(); const key = `${scope}:${req.ip ?? 'unknown'}`;
    const h = hits.get(key);
    if (!h || h.reset <= t) {
      hits.set(key, { n: 1, reset: t + 60_000 });
      if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      return;
    }
    if (++h.n > limit) throw new SpendXError('rate_limited', 'Too many requests. Please wait a minute and try again.', 429);
  };
  const safe = (fn: (req: ApiRequest) => Promise<ApiResponse>) => async (req: ApiRequest): Promise<ApiResponse> => {
    try { return await fn(req); } catch (e) {
      if (e instanceof SpendXError) return { status: e.httpStatus, body: { error: { code: e.code, message: e.message, details: e.details } } };
      if (e instanceof OneClickError) { log('1Click error', e); return { status: 502, body: { error: { code: 'upstream_error', message: 'NEAR Intents is not responding as expected. Please try again shortly.' } } }; }
      log('Unhandled error', e);
      return { status: 500, body: { error: { code: 'internal_error', message: 'Something went wrong on our side' } } };
    }
  };
  const ok = (body: unknown, status = 200): ApiResponse => ({ status, body });
  const session = (req: ApiRequest) => requireSession(d.auth, req.headers.authorization);

  return [
    // ----- merchant (authenticated) -----
    {
      method: 'POST', path: '/api/merchant/invoices',
      handler: safe(async (req) => {
        const s = session(req);
        const b = obj(req.body);
        const invoice = await d.invoices.createInvoice(s, {
          title: str(b, 'title', 200), description: str(b, 'description', 600, true) || undefined, amountUsd: str(b, 'amountUsd', 20), destAssetId: str(b, 'destAssetId'),
          recipient: str(b, 'recipient', 200), allowGroup: b.allowGroup !== false, expiresInMinutes: int(b, 'expiresInMinutes'),
          acknowledgeUncheckedAddress: b.acknowledgeUncheckedAddress === true,
        });
        let incentiveError: string | undefined;
        if (b.incentive !== undefined && b.incentive !== null) {
          try { await d.invoices.createCampaign(s, invoice.slug, incentiveBody(obj(b.incentive))); }
          catch (e) { if (e instanceof SpendXError) incentiveError = e.message; else throw e; } // the invoice itself exists and is valid
        }
        return ok({ invoice: d.invoices.view(await d.invoices.getBySlug(invoice.slug), { forMerchant: true }), incentiveError }, 201);
      }),
    },
    {
      method: 'GET', path: '/api/merchant/invoices',
      handler: safe(async (req) => {
        const s = session(req);
        const snaps = await d.invoices.listForMerchant(s);
        return ok({ invoices: snaps.map((x) => d.invoices.view(x, { forMerchant: true })) });
      }),
    },
    {
      method: 'GET', path: '/api/merchant/invoices/:slug',
      handler: safe(async (req) => {
        const s = session(req);
        const snap = await d.invoices.getBySlug(req.params.slug);
        if (snap.invoice.merchantAddress.toLowerCase() !== s.address.toLowerCase()) throw new SpendXError('not_found', 'Invoice not found', 404);
        return ok({ invoice: d.invoices.view(snap, { forMerchant: true }) });
      }),
    },
    {
      method: 'POST', path: '/api/merchant/invoices/:slug/campaigns',
      handler: safe(async (req) => {
        const s = session(req);
        await d.invoices.createCampaign(s, req.params.slug, incentiveBody(obj(req.body)));
        return ok({ invoice: d.invoices.view(await d.invoices.getBySlug(req.params.slug), { forMerchant: true }) }, 201);
      }),
    },
    {
      method: 'POST', path: '/api/merchant/invoices/:slug/cancel',
      handler: safe(async (req) => {
        const s = session(req);
        await d.invoices.cancelInvoice(s, req.params.slug);
        return ok({ invoice: d.invoices.view(await d.invoices.getBySlug(req.params.slug), { forMerchant: true }) });
      }),
    },
    {
      method: 'POST', path: '/api/merchant/invoices/:slug/rewards/:id/paid',
      handler: safe(async (req) => {
        const s = session(req);
        await d.invoices.markRewardPaid(s, req.params.slug, req.params.id, str(obj(req.body), 'txHash', 200));
        return ok({ invoice: d.invoices.view(await d.invoices.getBySlug(req.params.slug), { forMerchant: true }) });
      }),
    },

    // ----- contributors (public: the link is unguessable; every amount and state is decided on the server) -----
    {
      method: 'GET', path: '/api/invoices/:slug',
      handler: safe(async (req) => {
        throttle(req, 120, 'invoice-read');
        return ok({ invoice: d.invoices.view(await d.invoices.getBySlug(req.params.slug)) });
      }),
    },
    {
      method: 'POST', path: '/api/invoices/:slug/routes',
      handler: safe(async (req) => {
        throttle(req, 12, 'invoice-routes');
        const b = obj(req.body);
        const raw = b.candidates;
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) throw new SpendXError('invalid_body', 'Send between 1 and 40 candidate assets');
        const candidates = raw.map((c) => { const o = obj(c); return { assetId: str(o, 'assetId'), payerAddress: str(o, 'payerAddress', 128) }; });
        return ok(await d.invoices.solveRoutes(req.params.slug, { amountUsd: str(b, 'amountUsd', 20), candidates }));
      }),
    },
    {
      method: 'POST', path: '/api/invoices/:slug/contributions',
      handler: safe(async (req) => {
        throttle(req, 10, 'invoice-contribute');
        const b = obj(req.body);
        const r = await d.invoices.contribute(req.params.slug, { amountUsd: str(b, 'amountUsd', 20), contributorAddress: str(b, 'contributorAddress', 128), contributorFamily: family(str(b, 'contributorFamily', 8)) });
        return ok({ contributionId: r.contribution.id, requestSlug: r.requestSlug, invoice: d.invoices.view(r.snapshot) }, 201);
      }),
    },
  ];
}
