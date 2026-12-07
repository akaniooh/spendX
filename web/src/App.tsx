import { useEffect, useRef, useState } from 'react';
import { TabPane } from './components/TabPane.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { Layout } from './components/Layout.tsx';
import { AttemptTracker } from './components/AttemptTracker.tsx';
import { matchRoute } from './lib/route.ts';
import type { Route } from './lib/route.ts';
import { Pay } from './pages/Pay.tsx';
import { Merchant } from './pages/Merchant.tsx';
import { Landing } from './pages/Landing.tsx';
import { Swap } from './pages/Swap.tsx';
import { Activity } from './pages/Activity.tsx';
import { Portfolio } from './pages/Portfolio.tsx';
import { Payments } from './pages/Payments.tsx';
import { Invoices } from './pages/Invoices.tsx';
import { InvoiceCheckout } from './pages/InvoiceCheckout.tsx';
import { WalletProvider } from './wallets/WalletContext.tsx';

function useHashRoute(): Route {
  const [h, setH] = useState(() => window.location.hash.slice(1));
  useEffect(() => {
    const f = () => setH(window.location.hash.slice(1));
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return matchRoute(h);
}

/** Main tabs stay mounted once opened, so leaving and coming back keeps their data and form state (no refetch, no skeleton). */
const TAB_ROUTES = ['swap', 'payments', 'portfolio', 'activity', 'merchant', 'invoices'] as const;
type TabName = (typeof TAB_ROUTES)[number];
const isTab = (n: string): n is TabName => (TAB_ROUTES as readonly string[]).includes(n);
const TAB_PAGES: Record<TabName, () => JSX.Element> = {
  swap: () => <Swap />,
  payments: () => <Payments />,
  portfolio: () => <Portfolio />,
  activity: () => <Activity />,
  merchant: () => <Merchant />,
  invoices: () => <Invoices />,
};

export default function App() {
  const route = useHashRoute();
  const opened = useRef(new Set<TabName>());
  if (isTab(route.name)) opened.current.add(route.name);

  let page = null;
  switch (route.name) {
    case 'home': page = <Landing />; break;
    case 'pay': page = <Pay key={route.slug} slug={route.slug} />; break;
    case 'attempt': page = <AttemptTracker key={route.id} id={route.id} />; break;
    case 'invoice': page = <InvoiceCheckout key={route.slug} slug={route.slug} />; break;
    default:
      if (!isTab(route.name)) page = <section className="page-head"><h1>Page not found</h1><p><a className="link" href="#/">Go to SpendX home</a></p></section>;
  }
  const tabs = TAB_ROUTES.filter((n) => opened.current.has(n)).map((n) => (
    <TabPane key={n} active={route.name === n}>{TAB_PAGES[n]()}</TabPane>
  ));
  return <WalletProvider><Layout route={route}>{tabs}{page && <ErrorBoundary key={route.name}>{page}</ErrorBoundary>}</Layout></WalletProvider>;
}
