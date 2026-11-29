"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_LOCALE,
  getLocale,
  localeToHtmlLang,
  setLocale,
  subscribeLocale,
  type Locale,
} from "./index";
import { enUS } from "./en";
import { zhCN, type Messages } from "./messages";

const DICTIONARIES: Record<Locale, Messages> = {
  zh: zhCN,
  en: enUS,
};

export function messagesFor(locale: Locale): Messages {
  return DICTIONARIES[locale] ?? zhCN;
}

// Server snapshot: always the default locale so SSR/CSR markup matches; the
// client store re-hydrates from localStorage after mount via getSnapshot.
function getServerSnapshot() {
  return DEFAULT_LOCALE;
}

/** Subscribe to the shared locale store and read the active locale. */
export function useLocale() {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getServerSnapshot);
  const dict = messagesFor(locale);

  useEffect(() => {
    document.documentElement.lang = localeToHtmlLang(locale);
    document.title = dict.meta.title;
    document
      .querySelector('meta[name="description"]')
      ?.setAttribute("content", dict.meta.description);
  }, [locale, dict.meta.title, dict.meta.description]);

  return { locale, setLocale };
}

/** The full message dictionary for the active locale. */
export function useMessages(): Messages {
  const { locale } = useLocale();
  return messagesFor(locale);
}
