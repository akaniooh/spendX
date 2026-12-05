/**
 * "Back" that behaves the way people expect with hash routes: if they got to the
 * current page by navigating inside SpendX, step back through history (so they land
 * on whatever they came from: Swap, Activity, the invoice...). If the page was
 * opened directly (a pasted or shared link, a fresh tab), history.back() would leave
 * the app, so go to a sensible fallback page instead.
 */
let navigatedInApp = false;
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => { navigatedInApp = true; });
}

export function goBack(fallbackHref: string): void {
  if (navigatedInApp && window.history.length > 1) window.history.back();
  else window.location.hash = fallbackHref.replace(/^#/, '');
}
