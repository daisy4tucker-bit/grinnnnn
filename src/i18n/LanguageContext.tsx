import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  SUPPORTED_LANGUAGES,
  LANGUAGE_BY_CODE,
  COUNTRY_TO_LANGUAGE,
  LanguageOption,
  normalizeLanguageCode,
  detectBrowserPreferredLanguage,
  detectTimezoneCountry,
} from './languages';
import { BUILTIN_UI_TRANSLATIONS } from './translations';

export type DetectionSource = 'url' | 'saved' | 'country' | 'browser' | 'timezone' | 'manual' | 'default';

interface LanguageContextValue {
  language: string;
  languageInfo: LanguageOption;
  detectedCountry: string | null;
  detectionSource: DetectionSource;
  isTranslating: boolean;
  setLanguage: (code: string) => void;
  resetToAuto: () => void;
  supportedLanguages: LanguageOption[];
}

const STORAGE_LANG_KEY = 'grindr_site_language_pref';
const CACHE_PREFIX = 'grindr_tr_cache_v1_';

const LanguageContext = createContext<LanguageContextValue | null>(null);

function loadLanguageCache(langCode: string): Record<string, string> {
  const builtin = BUILTIN_UI_TRANSLATIONS[langCode] || {};
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${langCode}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return { ...parsed, ...builtin };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { ...builtin };
}

function persistLanguageCache(langCode: string, map: Record<string, string>) {
  try {
    const entries = Object.entries(map);
    const trimmed = entries.length > 1200 ? Object.fromEntries(entries.slice(-1200)) : map;
    localStorage.setItem(`${CACHE_PREFIX}${langCode}`, JSON.stringify(trimmed));
  } catch {
    // ignore quota errors
  }
}

function shouldSkipText(trimmed: string): boolean {
  if (!trimmed || trimmed.length < 2) return true;
  // Pure numbers, punctuation, symbols, counters (e.g. "1 / 6", "4.9", "23", "·", "→")
  if (!/[A-Za-z]/.test(trimmed)) return true;
  // Emails, URLs, social handles
  if (/^(@\S+|https?:\/\/\S+|\S+@\S+\.\S+)$/i.test(trimmed)) return true;
  // Pure timestamps like "10:45 AM" or "0:22"
  if (/^\d{1,2}:\d{2}(\s?(AM|PM))?$/i.test(trimmed)) return true;
  // Brand-only tokens
  if (/^(Grindr|Grindr LLC|©\s?\d{4}\s+Grindr LLC|SSL)$/i.test(trimmed)) return true;
  return false;
}

function isInsideSkippedElement(node: Node | null): boolean {
  let el: HTMLElement | null =
    node && node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement)
      : node?.parentElement || null;

  while (el) {
    const tag = el.tagName;
    if (
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'NOSCRIPT' ||
      tag === 'SVG' ||
      tag === 'CODE' ||
      tag === 'PRE' ||
      tag === 'TEXTAREA' ||
      tag === 'INPUT' ||
      tag === 'OPTION'
    ) {
      return true;
    }
    if (
      el.getAttribute('data-no-translate') === 'true' ||
      el.getAttribute('translate') === 'no'
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

export const LanguageProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [language, setLanguageState] = useState<string>(() => {
    if (typeof window === 'undefined') return 'en';

    // 1. Explicit URL param ?lang=es
    try {
      const params = new URLSearchParams(window.location.search);
      const urlLang = normalizeLanguageCode(params.get('lang'));
      if (urlLang) return urlLang;
    } catch {
      // ignore
    }

    // 2. Saved explicit user preference
    try {
      const saved = normalizeLanguageCode(localStorage.getItem(STORAGE_LANG_KEY));
      if (saved) return saved;
    } catch {
      // ignore
    }

    // 3. Browser preference (if non-English)
    const browserLang = detectBrowserPreferredLanguage();
    if (browserLang && browserLang !== 'en') {
      return browserLang;
    }

    // 4. Timezone-derived country fallback (if non-English)
    const tzCountry = detectTimezoneCountry();
    if (tzCountry) {
      const tzLang = COUNTRY_TO_LANGUAGE[tzCountry];
      if (tzLang && tzLang !== 'en' && LANGUAGE_BY_CODE[tzLang]) {
        return tzLang;
      }
    }

    return 'en';
  });

  const [detectedCountry, setDetectedCountry] = useState<string | null>(() => detectTimezoneCountry());
  const [detectionSource, setDetectionSource] = useState<DetectionSource>(() => {
    if (typeof window === 'undefined') return 'default';
    try {
      const params = new URLSearchParams(window.location.search);
      if (normalizeLanguageCode(params.get('lang'))) return 'url';
      if (normalizeLanguageCode(localStorage.getItem(STORAGE_LANG_KEY))) return 'saved';
    } catch {
      // ignore
    }
    const browserLang = detectBrowserPreferredLanguage();
    if (browserLang && browserLang !== 'en') return 'browser';
    const tzCountry = detectTimezoneCountry();
    if (tzCountry && COUNTRY_TO_LANGUAGE[tzCountry] && COUNTRY_TO_LANGUAGE[tzCountry] !== 'en') {
      return 'timezone';
    }
    return 'default';
  });

  const [isTranslating, setIsTranslating] = useState(false);

  // WeakMaps preserving original English content & tracking our own writes to stay React-safe
  const originalTextMapRef = useRef<WeakMap<Text, string>>(new WeakMap());
  const lastWrittenTextMapRef = useRef<WeakMap<Text, string>>(new WeakMap());
  const originalPlaceholderMapRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const lastWrittenPlaceholderMapRef = useRef<WeakMap<Element, string>>(new WeakMap());

  // Per-language translation dictionaries & in-flight trackers
  const dictionariesRef = useRef<Record<string, Record<string, string>>>({});
  const failedStringsRef = useRef<Record<string, Set<string>>>({});
  const inFlightStringsRef = useRef<Record<string, Set<string>>>({});
  const activeLanguageRef = useRef<string>(language);
  activeLanguageRef.current = language;

  const getDictionary = useCallback((langCode: string) => {
    if (!dictionariesRef.current[langCode]) {
      dictionariesRef.current[langCode] = loadLanguageCache(langCode);
    }
    return dictionariesRef.current[langCode];
  }, []);

  // Detect country/language from server request headers on initial visit
  const detectFromServerAndApply = useCallback(async (forceAuto: boolean) => {
    try {
      const hasUrlLang = Boolean(
        normalizeLanguageCode(new URLSearchParams(window.location.search).get('lang'))
      );
      const hasSavedPref = Boolean(normalizeLanguageCode(localStorage.getItem(STORAGE_LANG_KEY)));

      const res = await fetch('/api/locale/detect', {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        countryCode?: string | null;
        countryLanguage?: string | null;
        browserLanguage?: string | null;
        recommendedLanguage?: string | null;
        source?: 'country' | 'browser' | 'default';
      };

      if (data.countryCode) {
        setDetectedCountry(data.countryCode);
      }

      if (!forceAuto && (hasUrlLang || hasSavedPref)) {
        return;
      }

      const serverRecommended = normalizeLanguageCode(data.recommendedLanguage);
      if (serverRecommended && data.source === 'country') {
        setLanguageState(serverRecommended);
        setDetectionSource('country');
        return;
      }

      const browserLang = detectBrowserPreferredLanguage() || normalizeLanguageCode(data.browserLanguage);
      if (browserLang && browserLang !== 'en') {
        setLanguageState(browserLang);
        setDetectionSource('browser');
        return;
      }

      const tzCountry = detectTimezoneCountry();
      if (tzCountry) {
        const tzLang = COUNTRY_TO_LANGUAGE[tzCountry];
        if (tzLang && LANGUAGE_BY_CODE[tzLang]) {
          setDetectedCountry((prev) => prev || tzCountry);
          setLanguageState(tzLang);
          setDetectionSource('timezone');
          return;
        }
      }

      setLanguageState(serverRecommended || 'en');
      setDetectionSource(data.source || 'default');
    } catch {
      // keep client-detected fallback
    }
  }, []);

  useEffect(() => {
    void detectFromServerAndApply(false);
  }, [detectFromServerAndApply]);

  const setLanguage = useCallback((code: string) => {
    const normalized = normalizeLanguageCode(code) || 'en';
    try {
      localStorage.setItem(STORAGE_LANG_KEY, normalized);
    } catch {
      // ignore
    }
    setLanguageState(normalized);
    setDetectionSource('manual');
  }, []);

  const resetToAuto = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_LANG_KEY);
    } catch {
      // ignore
    }
    void detectFromServerAndApply(true);
  }, [detectFromServerAndApply]);

  // Keep <html lang="..." dir="..."> synchronized with active language
  const languageInfo = LANGUAGE_BY_CODE[language] || SUPPORTED_LANGUAGES[0];
  useEffect(() => {
    document.documentElement.lang = languageInfo.code;
    document.documentElement.dir = languageInfo.dir;
  }, [languageInfo]);

  // Automatic React-safe DOM text & placeholder translator with instant cache + Gemini batch fallback
  useEffect(() => {
    const root = document.getElementById('root');
    if (!root) return;

    const currentLang = language;
    const currentLangInfo = LANGUAGE_BY_CODE[currentLang] || SUPPORTED_LANGUAGES[0];

    const restoreEnglish = () => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const textNode = node as Text;
        const orig = originalTextMapRef.current.get(textNode);
        if (orig !== undefined && textNode.nodeValue !== orig) {
          lastWrittenTextMapRef.current.set(textNode, orig);
          textNode.nodeValue = orig;
        }
      }
      const inputs = root.querySelectorAll('input[placeholder], textarea[placeholder]');
      inputs.forEach((el) => {
        const origPh = originalPlaceholderMapRef.current.get(el);
        if (origPh !== undefined && el.getAttribute('placeholder') !== origPh) {
          lastWrittenPlaceholderMapRef.current.set(el, origPh);
          el.setAttribute('placeholder', origPh);
        }
      });
    };

    if (currentLang === 'en') {
      restoreEnglish();
      setIsTranslating(false);
      return;
    }

    let cancelled = false;
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    const dict = getDictionary(currentLang);
    if (!failedStringsRef.current[currentLang]) {
      failedStringsRef.current[currentLang] = new Set();
    }
    if (!inFlightStringsRef.current[currentLang]) {
      inFlightStringsRef.current[currentLang] = new Set();
    }

    const applyAndCollectMissing = () => {
      if (cancelled || activeLanguageRef.current !== currentLang) return;

      const missingSet = new Set<string>();
      const failedSet = failedStringsRef.current[currentLang];
      const inFlightSet = inFlightStringsRef.current[currentLang];

      // 1. Walk text nodes
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const textNode = node as Text;
        if (isInsideSkippedElement(textNode)) continue;

        const currentVal = textNode.nodeValue || '';
        const lastWritten = lastWrittenTextMapRef.current.get(textNode);

        // If React updated the node's text since our last write, refresh the original English source
        let original = originalTextMapRef.current.get(textNode);
        if (original === undefined || (lastWritten !== undefined && currentVal !== lastWritten)) {
          original = currentVal;
          originalTextMapRef.current.set(textNode, original);
        }

        const leadingSpace = original.match(/^\s*/)?.[0] || '';
        const trailingSpace = original.match(/\s*$/)?.[0] || '';
        const trimmed = original.trim();

        if (shouldSkipText(trimmed)) continue;

        const translated = dict[trimmed];
        if (translated) {
          const nextVal = `${leadingSpace}${translated}${trailingSpace}`;
          if (textNode.nodeValue !== nextVal) {
            lastWrittenTextMapRef.current.set(textNode, nextVal);
            textNode.nodeValue = nextVal;
          }
        } else if (!failedSet.has(trimmed) && !inFlightSet.has(trimmed)) {
          missingSet.add(trimmed);
        }
      }

      // 2. Walk input/textarea placeholders
      const inputs = root.querySelectorAll('input[placeholder], textarea[placeholder]');
      inputs.forEach((el) => {
        if (isInsideSkippedElement(el)) return;
        const currentPh = el.getAttribute('placeholder') || '';
        const lastWrittenPh = lastWrittenPlaceholderMapRef.current.get(el);

        let origPh = originalPlaceholderMapRef.current.get(el);
        if (origPh === undefined || (lastWrittenPh !== undefined && currentPh !== lastWrittenPh)) {
          origPh = currentPh;
          originalPlaceholderMapRef.current.set(el, origPh);
        }

        const trimmed = origPh.trim();
        if (shouldSkipText(trimmed)) return;

        const translated = dict[trimmed];
        if (translated) {
          if (el.getAttribute('placeholder') !== translated) {
            lastWrittenPlaceholderMapRef.current.set(el, translated);
            el.setAttribute('placeholder', translated);
          }
        } else if (!failedSet.has(trimmed) && !inFlightSet.has(trimmed)) {
          missingSet.add(trimmed);
        }
      });

      // 3. Batch-translate any untranslated strings via server endpoint
      if (missingSet.size > 0) {
        const batch = Array.from(missingSet).slice(0, 50);
        batch.forEach((s) => inFlightSet.add(s));
        setIsTranslating(true);

        void fetch('/api/translate/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetCode: currentLang,
            targetLanguage: currentLangInfo.englishName,
            strings: batch,
          }),
        })
          .then(async (res) => {
            const data = (await res.json().catch(() => null)) as {
              translations?: Record<string, string>;
            } | null;

            if (res.ok && data?.translations) {
              let addedAny = false;
              for (const [src, tr] of Object.entries(data.translations)) {
                if (tr && tr.trim()) {
                  dict[src] = tr.trim();
                  addedAny = true;
                }
              }
              if (addedAny) {
                persistLanguageCache(currentLang, dict);
              }
              // Mark any strings not returned so we don't retry infinitely
              for (const s of batch) {
                if (!dict[s]) failedSet.add(s);
              }
            } else {
              batch.forEach((s) => failedSet.add(s));
            }
          })
          .catch(() => {
            batch.forEach((s) => failedSet.add(s));
          })
          .finally(() => {
            batch.forEach((s) => inFlightSet.delete(s));
            if (!cancelled && activeLanguageRef.current === currentLang) {
              setIsTranslating(inFlightSet.size > 0);
              // Re-apply freshly cached translations and pick up any remaining queue
              if (scanTimer) clearTimeout(scanTimer);
              scanTimer = setTimeout(applyAndCollectMissing, 40);
            }
          });
      } else {
        setIsTranslating(inFlightSet.size > 0);
      }
    };

    const scheduleScan = () => {
      if (cancelled) return;
      if (scanTimer) clearTimeout(scanTimer);
      scanTimer = setTimeout(applyAndCollectMissing, 60);
    };

    // Run immediately on language change
    applyAndCollectMissing();

    // Observe DOM mutations as modals, tabs, and dynamic profiles mount or update
    const observer = new MutationObserver(() => {
      scheduleScan();
    });

    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      cancelled = true;
      observer.disconnect();
      if (scanTimer) clearTimeout(scanTimer);
    };
  }, [language, getDictionary]);

  return (
    <LanguageContext.Provider
      value={{
        language,
        languageInfo,
        detectedCountry,
        detectionSource,
        isTranslating,
        setLanguage,
        resetToAuto,
        supportedLanguages: SUPPORTED_LANGUAGES,
      }}
    >
      {children}
    </LanguageContext.Provider>
  );
};

export function useLanguage(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return ctx;
}
