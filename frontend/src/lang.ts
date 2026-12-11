/**
 * Language of the public pages (landing). Spanish by default; English when
 * the person picks it (remembered in this browser) or their browser asks for
 * it on the first visit.
 */
import { useEffect, useState } from "react";

export type Lang = "es" | "en";

const KEY = "caudal.lang";

function initial(): Lang {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "es" || saved === "en") return saved;
  } catch {
    // storage blocked: fall back to the browser language
  }
  return typeof navigator !== "undefined" &&
    navigator.language?.toLowerCase().startsWith("en")
    ? "en"
    : "es";
}

export function useLang(): [Lang, (l: Lang) => void] {
  const [lang, setLang] = useState<Lang>(initial);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const pick = (l: Lang) => {
    try {
      localStorage.setItem(KEY, l);
    } catch {
      // not remembered, still switches
    }
    setLang(l);
  };
  return [lang, pick];
}
