/**
 * Language of the public pages (landing). Always Spanish by default; English
 * only when the person picks it (remembered in this browser).
 */
import { useEffect, useState } from "react";

export type Lang = "es" | "en";

const KEY = "caudal.lang";

function initial(): Lang {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "es" || saved === "en") return saved;
  } catch {
    // storage blocked: default
  }
  return "es";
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
