import type { InvoiceView } from '../lib/invoice.ts';

/** Confirmed money (solid), money on its way (light) and what is still open. Confirmed is the only part that counts as funded. */
export function FundingProgress({ p }: { p: InvoiceView['progress'] }) {
  const total = Number(p.totalUsd) || 1;
  const done = Math.min(100, (Number(p.confirmedUsd) / total) * 100);
  const moving = Math.min(100 - done, (Number(p.inProgressUsd) / total) * 100);
  return (
    <div className="fund">
      <div className="fund-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.percent} aria-label={`${p.percent}% funded`}>
        <i className="done" style={{ width: `${done}%` }} />
        <i className="moving" style={{ width: `${moving}%` }} />
      </div>
      <div className="fund-legend">
        <span><b>${p.confirmedUsd}</b> confirmed of ${p.totalUsd}</span>
        {Number(p.inProgressUsd) > 0 && <span className="muted">${p.inProgressUsd} on its way</span>}
        <span className="muted">${p.outstandingUsd} outstanding</span>
      </div>
    </div>
  );
}
