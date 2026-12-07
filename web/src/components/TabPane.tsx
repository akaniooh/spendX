import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary.tsx';

/** Browser tab hidden for longer than this counts as "away": coming back refreshes the page's data. */
const AWAY_MS = 30_000;

interface PaneState { active: boolean; /** goes up by one each time the user comes back to this tab */ returns: number }
const PaneCtx = createContext<PaneState>({ active: true, returns: 0 });

/** Is this page the one on screen? (Pages kept alive in the background are not.) */
export const useTabActive = (): boolean => useContext(PaneCtx).active;

/**
 * A number that changes every time the user returns to this page: from another SpendX tab, or after being away from
 * the browser tab for a while. Put it in an effect's dependencies to refresh data quietly, with no reload and no skeleton.
 */
export const useReturns = (): number => useContext(PaneCtx).returns;

/**
 * Keeps a page mounted while another tab is shown, so its data, form fields and scroll-independent state are still
 * there when the user comes back. `display: contents` keeps the page's layout exactly as if it were a direct child of <main>.
 */
export function TabPane({ active, children }: { active: boolean; children: ReactNode }) {
  const [returns, setReturns] = useState(0);
  const wasActive = useRef(active);
  const awaySince = useRef<number | null>(null);

  useEffect(() => {
    if (active && !wasActive.current) setReturns((n) => n + 1);
    wasActive.current = active;
  }, [active]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') { awaySince.current = Date.now(); return; }
      const since = awaySince.current;
      awaySince.current = null;
      if (wasActive.current && since !== null && Date.now() - since > AWAY_MS) setReturns((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const value = useMemo(() => ({ active, returns }), [active, returns]);
  return (
    <PaneCtx.Provider value={value}>
      <div className="tab-pane" hidden={!active} aria-hidden={!active} style={{ display: active ? 'contents' : 'none' }}>
        <ErrorBoundary>{children}</ErrorBoundary>
      </div>
    </PaneCtx.Provider>
  );
}
