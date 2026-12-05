"use client";

import { useEffect, useRef, useState } from "react";
import { useMessages } from "@/app/lib/i18n/context";
import type { Messages } from "@/app/lib/i18n/messages";
import { sessionTimestamp } from "@/app/lib/bridge/session-metadata";

export type SessionInfo = { id: string; startedAt: string; summary?: string };

type Props = {
  sessions: SessionInfo[];
  active: string | null; // Actual session UUID when known; null when unresolved
  busy: boolean;
  disabled: boolean;
  onNew: () => void;
  onRestore: (sessionId: string) => void;
  onOpen?: () => void;
};

/** Session actions behind one overflow button — summaries identify the topic,
 * relative timestamps and the current marker identify the session. */
export default function SessionMenu({ sessions, active, busy, disabled, onNew, onRestore, onOpen }: Props) {
  const m = useMessages();
  const sm = m.agentPanel.sessionMenu;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onPointer = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  const latest = sessions[0];
  const history = sessions.filter((s) => s.id !== latest?.id);
  const isActive = (session: SessionInfo) => session.id.toLowerCase() === active?.toLowerCase();
  const title = (session: SessionInfo) => session.summary?.trim() || `${sm.untitledSession} · ${session.id.slice(0, 8)}`;
  const detail = (session: SessionInfo) => `${relativeTime(session.startedAt, m)}${isActive(session) ? ` · ${sm.current}` : ""}`;

  const pick = (fn: () => void) => () => { setOpen(false); fn(); };

  const items = (
    <>
      <MenuItem label={sm.newSession} onClick={pick(onNew)} disabled={busy} />
      {latest && (
        <MenuItem label={title(latest)} detail={`${sm.restoreLatest({ time: relativeTime(latest.startedAt, m) })}${isActive(latest) ? ` · ${sm.current}` : ""}`} current={isActive(latest)} onClick={pick(() => onRestore(latest.id))} disabled={busy || isActive(latest)} />
      )}
      {history.length > 0 && (
        <div className="max-h-72 overflow-y-auto border-t border-[var(--brand-line)] pt-1" role="group" aria-label={sm.historyLabel}>
          <p className="px-3 pb-1 pt-1.5 text-xs text-[var(--brand-muted)]">{sm.historyLabel}</p>
          {history.map((s) => (
            <MenuItem key={s.id} label={title(s)} detail={detail(s)} current={isActive(s)} onClick={pick(() => onRestore(s.id))} disabled={busy || isActive(s)} indent />
          ))}
        </div>
      )}
      {sessions.length === 0 && (
        <p className="px-3 py-2 text-xs text-[var(--brand-muted)]">{sm.emptyHistory}</p>
      )}
    </>
  );

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label={sm.label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => { if (!open) onOpen?.(); setOpen((v) => !v); }}
        disabled={disabled}
        className="flex h-10 w-10 items-center justify-center rounded-md text-[var(--brand-ink)] hover:bg-[#eff5d9] disabled:pointer-events-none disabled:opacity-40"
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" />
        </svg>
      </button>
      {open && (
        <>
          {/* Mobile: full-width bottom sheet */}
          <div role="menu" className="fixed inset-x-0 bottom-0 z-50 rounded-t-xl border-t border-[var(--brand-line)] bg-[var(--brand-paper)] p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(0,0,0,0.12)] sm:hidden">
            <div className="mx-auto mb-1 h-1 w-9 rounded-full bg-[#d5d8ca]" aria-hidden="true" />
            {items}
          </div>
          {/* Desktop: dropdown under the button */}
          <div role="menu" className="absolute right-0 top-full z-50 mt-1 hidden w-80 max-w-[calc(100vw-2rem)] rounded-lg border border-[var(--brand-line)] bg-[var(--brand-paper)] p-1.5 shadow-[4px_4px_0_#e6ebdb] sm:block">
            {items}
          </div>
        </>
      )}
    </div>
  );
}

function MenuItem({ label, detail, current, onClick, disabled, indent }: { label: string; detail?: string; current?: boolean; onClick: () => void; disabled?: boolean; indent?: boolean }) {
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={current ? "true" : undefined}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full flex-col items-start rounded-md px-3 py-2.5 text-left hover:bg-[#eff5d9] disabled:opacity-40 ${indent ? "pl-5" : ""}`}
    >
      <span className="w-full truncate text-sm text-[var(--brand-ink)]">{label}</span>
      {detail && <span className="w-full truncate text-xs text-[var(--brand-muted)]">{detail}</span>}
    </button>
  );
}

function relativeTime(iso: string, m: Messages): string {
  const t = Date.parse(sessionTimestamp(iso));
  if (!Number.isFinite(t)) return iso;
  const diff = Date.now() - t;
  const minutes = Math.floor(diff / 60_000);
  const r = m.agentPanel.sessionMenu.relative;
  if (minutes < 1) return r.justNow;
  if (minutes < 60) return r.minutesAgo({ count: String(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return r.hoursAgo({ count: String(hours) });
  return r.daysAgo({ count: String(Math.floor(hours / 24)) });
}
