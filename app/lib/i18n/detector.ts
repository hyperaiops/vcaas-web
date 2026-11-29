"use client";

import { useEffect } from "react";
import { getLocale, LOCALE_STORAGE_KEY, setLocale, DEFAULT_LOCALE, type Locale } from "./index";

// Parse a q-weighted Accept-Language / navigator.languages list, choosing the
// first supported locale by weight (weights descending, ties keep order).
function bestMatch(languages: readonly string[]): Locale {
  const scored = languages
    .map((raw) => {
      const [tag, ...params] = raw.trim().split(";");
      const q = params
        .map((p) => p.trim())
        .find((p) => p.startsWith("q="));
      return { tag: tag.toLowerCase(), q: q ? Number.parseFloat(q.slice(2)) : 1 };
    })
    .filter((item) => item.tag && item.q > 0)
    .sort((a, b) => b.q - a.q);
  for (const { tag } of scored) {
    if (tag.startsWith("zh")) return "zh";
    if (tag.startsWith("en")) return "en";
  }
  return DEFAULT_LOCALE;
}

/**
 * Detect the user's browser language once per page load and apply it, unless
 * the user already made an explicit choice (stored preference exists).
 * Only re-renders subscribers — never remounts the WebContainer or Monaco.
 */
export function LocaleDetector() {
  useEffect(() => {
    // If the user explicitly chose a locale before, respect it.
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    } catch {
      stored = null;
    }
    if (stored === "zh" || stored === "en") return;

    const languages =
      window.navigator.languages?.length > 0
        ? window.navigator.languages
        : [window.navigator.language ?? ""];
    const detected = bestMatch(languages);
    if (detected !== getLocale()) setLocale(detected);
  }, []);
  return null;
}
