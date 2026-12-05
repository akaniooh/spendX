import { Icon } from './Icon.tsx';
import type { IconName } from './Icon.tsx';

/** Payment links and Smart Checkout are one merchant feature, so they share one nav item and switch here. The optional action sits beside the tabs. */
export function MerchantTabs({ current, action }: { current: 'links' | 'invoices'; action?: { label: string; icon: IconName; primary?: boolean; onClick: () => void } }) {
  const go = (hash: string) => { if (window.location.hash !== hash) window.location.hash = hash; };
  return (
    <div className="m-toolbar">
      <div className="seg merchant-tabs" role="group" aria-label="Merchant tools">
        <button type="button" aria-pressed={current === 'links'} onClick={() => go('#/merchant')}><Icon name="link" size={15} /> Payment links</button>
        <button type="button" aria-pressed={current === 'invoices'} onClick={() => go('#/invoices')}><Icon name="coins" size={15} /> Smart Checkout</button>
      </div>
      {action && <button type="button" className={`m-action ${action.primary ? 'primary' : ''}`} onClick={action.onClick}><Icon name={action.icon} size={16} />{action.label}</button>}
    </div>
  );
}
