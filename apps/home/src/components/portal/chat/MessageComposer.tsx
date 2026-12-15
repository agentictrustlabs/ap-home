'use client';

import { PaperclipIcon } from '../../shared/Icons';
import { useLayoutEffect, useRef, useState } from 'react';
import { EmojiButton } from './EmojiButton';
import { fileToMessageDataUrl } from '../../../lib/avatar-store';
import { buildMessageBody } from './message-content';

export function MessageComposer({
  value,
  onChange,
  onSend,
  disabled,
  busy,
  placeholder = 'Message…',
}: {
  value: string;
  onChange: (v: string) => void;
  /** Resolve `false` when the message was NOT sent: the draft is then kept, so it can be sent again. */
  onSend: (body: string) => void | boolean | Promise<void | boolean>;
  disabled?: boolean;
  busy?: boolean;
  placeholder?: string;
}) {
  const [pendingImage, setPendingImage] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  // One line until the text needs more, then it grows with the text (the stylesheet caps it and scrolls after that).
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const canSend = !disabled && !busy && (value.trim().length > 0 || pendingImage);

  const send = () => {
    if (!canSend) return;
    const body = buildMessageBody(value, pendingImage);
    void Promise.resolve(onSend(body)).then((sent) => {
      if (sent === false) return; // not sent: the words stay in the box
      onChange('');
      setPendingImage(null);
    });
  };

  const attach = async (file: File) => {
    try {
      setPendingImage(await fileToMessageDataUrl(file));
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="chat-composer-bar">
      <div className={`chat-composer${busy ? ' chat-composer--busy' : ''}`}>
        <button
          type="button"
          className="chat-composer__attach"
          title="Attach image"
          disabled={disabled}
          onClick={() => fileRef.current?.click()}
        >
          <PaperclipIcon size={16} />
        </button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void attach(f);
          e.target.value = '';
        }} />
        <textarea
          ref={textRef}
          rows={1}
          value={value}
          disabled={disabled}
          readOnly={busy}
          aria-label={placeholder}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => {
            const item = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
            if (!item) return;
            const file = item.getAsFile();
            if (file) {
              e.preventDefault();
              void attach(file);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        {busy
          ? <span className="chat-composer__status" role="status">Sending…</span>
          : <EmojiButton onPick={(em) => onChange(value + em)} disabled={disabled} />}
      </div>
      {pendingImage && (
        <div style={{ position: 'absolute', bottom: 72, left: 16, display: 'flex', alignItems: 'center', gap: 8, background: '#fff', border: '1px solid var(--color-border)', borderRadius: 12, padding: 6 }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={pendingImage} alt="" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 8 }} />
          <button type="button" className="ghost" style={{ minHeight: 0, padding: '0.2rem 0.5rem' }} onClick={() => setPendingImage(null)}>Remove</button>
        </div>
      )}
      <button type="button" className={`chat-send-btn${busy ? ' chat-send-btn--busy' : ''}`} aria-label={busy ? 'Sending message' : 'Send message'} disabled={!canSend} onClick={send} title={busy ? 'Sending…' : 'Send'}>
        {busy
          ? <span className="chat-send-btn__spinner" aria-hidden="true" />
          : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" /><path d="m5 12 7-7 7 7" />
            </svg>
          )}
      </button>
    </div>
  );
}
