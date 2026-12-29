'use client';

import type { ComponentPropsWithRef, ReactNode } from 'react';

// Keep the same button when switching workspaces is unavailable, without mounting
// the managed-agent list, persona return flow or profile photo cache.
export function WorkspaceTrigger({ icon, label, caption, ...button }: {
  icon: ReactNode;
  label: string;
  caption: string;
} & ComponentPropsWithRef<'button'>) {
  return (
    <button
      type="button"
      {...button}
      aria-label="Switch workspace"
      style={{
        display: 'flex', alignItems: 'center', gap: '.5rem', padding: '.3rem .6rem', minHeight: 0,
        background: 'var(--color-surface)', border: '1px solid var(--color-border-strong)', borderRadius: 8,
        color: button.disabled ? undefined : 'var(--color-text-primary)',
        cursor: button.disabled ? 'not-allowed' : 'pointer', fontWeight: 400,
        maxWidth: 'min(260px, 100%)',
      }}
    >
      {icon}
      <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0, maxWidth: 200 }}>
        <span style={{ fontWeight: 650, fontSize: '.84rem', lineHeight: 1.15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 'min(170px, 100%)' }}>
          {label}
        </span>
        <span style={{ fontSize: '.66rem', opacity: 0.6, lineHeight: 1.1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 'min(190px, 100%)' }}>{caption}</span>
      </span>
      <span aria-hidden style={{ opacity: 0.5, fontSize: '.7rem' }}>▾</span>
    </button>
  );
}
