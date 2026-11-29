"use client";

import { LOCALE_LABELS, LOCALES, type Locale } from "@/app/lib/i18n";
import { useLocale, useMessages } from "@/app/lib/i18n/context";

export default function LanguageSwitcher({ className = "" }: { className?: string }) {
  const { locale, setLocale } = useLocale();
  const m = useMessages();
  return (
    <label className={`inline-flex shrink-0 items-center gap-1.5 ${className}`}>
      <span className="sr-only">{m.common.languageLabel}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" className="text-[var(--brand-muted)]">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6" />
        <path d="M3.5 12h17M12 3c2.3 2.4 3.5 5.5 3.5 9s-1.2 6.6-3.5 9c-2.3-2.4-3.5-5.5-3.5-9S9.7 5.4 12 3Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <select
        aria-label={m.common.languageLabel}
        value={locale}
        onChange={(event) => setLocale(event.target.value as Locale)}
        className="min-h-9 cursor-pointer rounded-md border border-[#d4d8ca] bg-transparent px-2 py-1 text-[13px] text-[var(--brand-muted)] hover:bg-[#eceee3]"
      >
        {LOCALES.map((l) => (
          <option key={l} value={l}>
            {LOCALE_LABELS[l]}
          </option>
        ))}
      </select>
    </label>
  );
}
