export type Locale = "zh" | "en";

export const LOCALES: Locale[] = ["zh", "en"];

export const DEFAULT_LOCALE: Locale = "zh";

export const LOCALE_LABELS: Record<Locale, string> = {
  zh: "中文",
  en: "English",
};

export const LOCALE_STORAGE_KEY = "sxym-locale";

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as string[]).includes(value);
}

export function normalizeLocale(value: unknown): Locale {
  if (isLocale(value)) return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower.startsWith("zh")) return "zh";
    if (lower.startsWith("en")) return "en";
  }
  return DEFAULT_LOCALE;
}

export function localeToHtmlLang(locale: Locale): string {
  return locale === "zh" ? "zh-CN" : "en";
}

// ---------------------------------------------------------------------------
// Client locale store
//
// Module-level store shared by every component in the page. Using an external
// store (instead of React context) lets AgentPanel / WebContainerPreview /
// CodeEditor subscribe without a provider above them, so switching locale only
// re-renders subscribers — it never remounts the WebContainer, the Monaco
// singleton, or the agent lease.
// ---------------------------------------------------------------------------

export const LOCALE_CHANGE_EVENT = "sxym-locale-change";

let currentLocale: Locale | null = null;
const listeners = new Set<() => void>();

function readStoredLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** Current locale. SSR / pre-hydration always returns DEFAULT_LOCALE. */
export function getLocale(): Locale {
  if (currentLocale === null) currentLocale = readStoredLocale();
  return currentLocale;
}

/** Persist and broadcast a locale change to all subscribers. */
export function setLocale(locale: Locale): void {
  if (!isLocale(locale)) return;
  currentLocale = locale;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // Storage may be unavailable (private mode); the in-memory value still applies.
    }
  }
  for (const listener of [...listeners]) listener();
}

/**
 * Subscribe to locale changes. Returns an unsubscribe function.
 * Cross-tab changes (storage event) are folded in by `useLocale`.
 */
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
