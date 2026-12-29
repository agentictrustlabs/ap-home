'use client';

import type { CSSProperties } from 'react';
import { whitelabel } from '../../whitelabel/config';
import { buildUserMenu } from './nav';
import { personItem } from './person-availability';

// Both placements retain the estate's original order. Unavailable actions have
// no link target, so a modified click or keyboard command cannot open them.
export function AccountMenuLinks({ reserved, className, style }: {
  reserved: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  return buildUserMenu(whitelabel).map(item => {
    const { id, label, href, disabledReason } = reserved ? personItem(item) : item;
    if (disabledReason) {
      return (
        <button
          key={id} type="button" role="menuitem" disabled aria-disabled="true" title={disabledReason}
          className={[className, 'home-unavailable'].filter(Boolean).join(' ')}
          style={style && { ...style, color: undefined, cursor: 'not-allowed' }}
        >
          {label}
        </button>
      );
    }
    return <a key={id} role="menuitem" href={href} className={className} style={style}>{label}</a>;
  });
}
