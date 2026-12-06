import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useWallets } from '../wallets/WalletContext.tsx';
import { shortAddr } from '../lib/labels.ts';
import type { Route } from '../lib/route.ts';
import { scrollToSection } from '../lib/landing.ts';
import { Brand, Icon } from './Icon.tsx';
import { WalletModal } from './WalletModal.tsx';
import { SettingsMenu } from './SettingsMenu.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import { CoinGeckoCredit } from './CoinGeckoCredit.tsx';
import { SettingsProvider } from '../settings/SettingsContext.tsx';

const NAV: { label: string; href: string; names: Route['name'][] }[] = [
  { label: 'Swap', href: '#/swap', names: ['swap'] },
  { label: 'Payments', href: '#/payments', names: ['payments', 'pay'] },
  { label: 'Merchant', href: '#/merchant', names: ['merchant', 'invoices'] },
  { label: 'Portfolio', href: '#/portfolio', names: ['portfolio'] },
  { label: 'Activity', href: '#/activity', names: ['activity', 'attempt'] },
];

/** Only speaks up when something is wrong: an always-on "online" badge would be noise. */
function useServerDown(): boolean {
  const [down, setDown] = useState(false);
  useEffect(() => {
    let off = false;
    const ping = () => fetch('/api/health').then((r) => !off && setDown(!r.ok)).catch(() => !off && setDown(true));
    ping();
    const t = setInterval(ping, 30_000);
    return () => { off = true; clearInterval(t); };
  }, []);
  return down;
}

/** Landing-page footer: the brand, two columns of links and the risk note. */
function LandingFooter() {
  return (
    <footer className="lp-footer">
      <div className="lp-footer-top">
        <div className="lp-footer-brand">
          <Brand footer />
          <p>One-click cross-chain swaps, transfers and payment links.</p>
          <span className="lp-footer-pill"><i />Built on NEAR Intents</span>
        </div>
        <div className="lp-footer-col">
          <h4>Product</h4>
          <a href="#/swap">Swap</a>
          <a href="#/portfolio">Portfolio intelligence</a>
          <a href="#/merchant">Payment links</a>
          <a href="#/invoices">Smart Checkout</a>
          <button onClick={() => scrollToSection('networks')}>Networks and tokens</button>
        </div>
        <div className="lp-footer-col">
          <h4>Learn</h4>
          <button onClick={() => scrollToSection('how')}>How it works</button>
          <button onClick={() => scrollToSection('built-on')}>NEAR Intents</button>
          <button onClick={() => scrollToSection('faq')}>FAQ</button>
        </div>
      </div>
      <div className="lp-footer-bottom">
        <span>© 2026 SpendX. All rights reserved. <CoinGeckoCredit />.</span>
        <span>Digital assets are volatile and carry risk. Nothing on this site is financial advice.</span>
      </div>
    </footer>
  );
}

export function Layout({ route, children }: { route: Route; children: ReactNode }) {
  const w = useWallets();
  const down = useServerDown();
  const [menu, setMenu] = useState(false);
  useEffect(() => { setMenu(false); }, [route.name]);
  const first = w.evm?.address ?? w.svm?.address ?? w.near?.address ?? null;

  return (
    <SettingsProvider>
    <div className={route.name === 'home' ? 'app landing' : 'app'}>
      {route.name === 'home' ? (
        <header className="topbar lp-top">
          <Brand />
          <nav className="nav" aria-label="Sections">
            <button onClick={() => scrollToSection('intelligence')}>Intelligence</button>
            <button onClick={() => scrollToSection('smart-checkout')}>Smart Checkout</button>
            <button onClick={() => scrollToSection('how')}>How it works</button>
            <button onClick={() => scrollToSection('payments')}>Payment links</button>
            <button onClick={() => scrollToSection('faq')}>FAQ</button>
          </nav>
          <div className="topbar-end"><a className="lp-launch" href="#/swap">Launch app</a></div>
        </header>
      ) : (
      <header className="topbar">
        <Brand />
        {menu && <button className="nav-scrim" aria-label="Close menu" onClick={() => setMenu(false)} />}
        <nav className={menu ? 'nav open' : 'nav'} aria-label="Main">
          {NAV.map((n) => (
            <a key={n.href} href={n.href} className={n.names.includes(route.name) ? 'active' : ''} aria-current={n.names.includes(route.name) ? 'page' : undefined}>{n.label}</a>
          ))}
        </nav>
        <div className="topbar-end">
          {down && <span className="server-warning" role="status">Server unreachable</span>}
          <button className={`wallet-button ${w.connectedCount ? 'connected' : ''}`} onClick={w.openWalletModal}>
            <Icon name="wallet" size={18} />
            {w.connectedCount === 0 ? <><span className="wl-long">Connect wallet</span><span className="wl-short">Connect</span></> : first ? shortAddr(first, 4, 4) : 'Wallets'}
            {w.connectedCount > 1 && ` +${w.connectedCount - 1}`}
          </button>
          <ErrorBoundary silent><SettingsMenu /></ErrorBoundary>
          <button className="menu-button" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon name={menu ? 'close' : 'menu'} /></button>
        </div>
      </header>
      )}
      <main><ErrorBoundary key={route.name}>{children}</ErrorBoundary></main>
      {route.name === 'home' ? <LandingFooter /> : (
      <footer>
        <Brand footer />
        <span>© 2026 SpendX</span>
        <CoinGeckoCredit />
        <div className="links">
          <a href="https://docs.near-intents.org/" target="_blank" rel="noreferrer noopener">NEAR Intents docs</a>
          <a href="https://explorer.near-intents.org/" target="_blank" rel="noreferrer noopener">Intents explorer</a>
        </div>
      </footer>
      )}
      <WalletModal />
    </div>
    </SettingsProvider>
  );
}
