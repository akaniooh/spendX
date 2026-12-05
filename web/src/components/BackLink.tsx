import type { MouseEvent } from 'react';
import { goBack } from '../lib/back.ts';
import { Icon } from './Icon.tsx';

/** Back to the previous page; `fallback` (a hash link) is used when there is no in-app history. */
export function BackLink({ fallback, label = 'Back' }: { fallback: string; label?: string }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    // Let modified clicks (new tab, etc.) use the real href.
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    goBack(fallback);
  };
  return <a className="back-link" href={fallback} onClick={onClick}><Icon name="back" size={18} />{label}</a>;
}
