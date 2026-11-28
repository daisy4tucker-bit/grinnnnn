import React, { useState, useRef, useEffect } from 'react';
import { Languages, Check, ChevronDown, Search, Sparkles, Loader2, X } from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext';

interface LanguageSelectorProps {
  variant?: 'dark' | 'yellow' | 'hero';
  compact?: boolean;
  align?: 'left' | 'right';
}

const QUICK_LANGUAGE_CODES = ['en', 'es', 'fr', 'pt', 'de', 'ar'];

export const LanguageSelector: React.FC<LanguageSelectorProps> = ({
  variant = 'dark',
  compact = false,
  align = 'right',
}) => {
  const {
    language,
    languageInfo,
    detectedCountry,
    detectionSource,
    isTranslating,
    setLanguage,
    resetToAuto,
    supportedLanguages,
  } = useLanguage();

  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleEscape);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen]);

  const filtered = supportedLanguages.filter((opt) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      opt.nativeName.toLowerCase().includes(q) ||
      opt.englishName.toLowerCase().includes(q) ||
      opt.code.toLowerCase().includes(q)
    );
  });

  const quickLanguages = QUICK_LANGUAGE_CODES.map((code) =>
    supportedLanguages.find((l) => l.code === code)
  ).filter((l): l is NonNullable<typeof l> => Boolean(l));

  const isAutoMode =
    detectionSource === 'country' ||
    detectionSource === 'browser' ||
    detectionSource === 'timezone';

  // High-contrast, unmistakable button styling per surface
  const buttonClasses =
    variant === 'yellow'
      ? 'bg-black hover:bg-neutral-900 text-white border-2 border-black shadow-lg shadow-black/25 hover:scale-[1.02] active:scale-95'
      : variant === 'hero'
      ? 'bg-gradient-to-r from-[#1a1a20] via-[#17171c] to-[#1a1a20] hover:from-[#22222a] hover:to-[#22222a] text-white border-2 border-[#ffce00] shadow-xl shadow-[#ffce00]/20 hover:shadow-[#ffce00]/35 hover:scale-[1.02] active:scale-95'
      : 'bg-[#18181d] hover:bg-[#222229] text-white border border-[#ffce00]/80 shadow-md shadow-[#ffce00]/15 hover:border-[#ffce00] active:scale-95';

  return (
    <div
      ref={containerRef}
      data-no-translate="true"
      translate="no"
      className="relative inline-block text-left"
    >
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        className={`group inline-flex items-center gap-2 rounded-full font-extrabold text-xs transition-all duration-150 cursor-pointer ${
          compact
            ? 'pl-1.5 pr-2.5 py-1.5'
            : variant === 'hero'
            ? 'pl-2 pr-3.5 py-1.5'
            : 'pl-2 pr-3 py-2 w-full justify-between'
        } ${buttonClasses}`}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-label={`Change website language (${languageInfo.nativeName})`}
        title={`Translate website (${languageInfo.nativeName})`}
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          {/* Distinctive gold A/文 translation badge */}
          <span className="relative w-6 h-6 rounded-full bg-[#ffce00] text-black flex items-center justify-center shrink-0 shadow-sm">
            {isTranslating ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin stroke-[2.5]" />
            ) : (
              <Languages className="w-3.5 h-3.5 stroke-[2.5]" />
            )}
            <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[#00e676] ring-2 ring-black" />
          </span>

          <span className="text-sm leading-none shrink-0">{languageInfo.flag}</span>

          {compact ? (
            <span className="font-black tracking-wide text-[11px] uppercase text-white">
              {languageInfo.code.toUpperCase()}
            </span>
          ) : (
            <span className="flex flex-col items-start leading-tight min-w-0">
              <span className="text-[9px] font-black uppercase tracking-wider text-[#ffce00]">
                Language
              </span>
              <span className="truncate font-extrabold text-xs text-white">
                {languageInfo.nativeName}
              </span>
            </span>
          )}
        </span>

        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 text-[#ffce00] transition-transform duration-150 ${
            isOpen ? 'rotate-180' : ''
          }`}
        />
      </button>

      {isOpen && (
        <>
          {/* Mobile backdrop for crisp focus and tap-outside dismissal */}
          <div
            className="sm:hidden fixed inset-0 z-40 bg-black/65 backdrop-blur-xs"
            onClick={() => setIsOpen(false)}
          />

          <div
            className={`fixed sm:absolute z-50 left-3 right-3 top-16 sm:top-auto sm:mt-2 sm:w-72 rounded-2xl bg-[#16161b] border-2 border-[#ffce00]/45 shadow-2xl shadow-black/90 overflow-hidden text-white animate-in fade-in zoom-in-95 duration-150 ${
              align === 'left' ? 'sm:left-0 sm:right-auto' : 'sm:right-0 sm:left-auto'
            }`}
          >
            {/* Header, Quick Switch & Search */}
            <div className="p-3 border-b border-white/10 space-y-2.5 bg-black/40">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="w-5 h-5 rounded-full bg-[#ffce00] text-black flex items-center justify-center">
                    <Languages className="w-3 h-3 stroke-[2.5]" />
                  </span>
                  <span className="text-[11px] font-black uppercase tracking-wider text-[#ffce00]">
                    Translate Site
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  {detectedCountry && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-white/10 text-neutral-200 border border-white/10">
                      {detectedCountry}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setIsOpen(false)}
                    className="sm:hidden p-1 rounded-full bg-white/10 text-neutral-300 hover:text-white"
                    aria-label="Close language menu"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Popular one-tap languages */}
              <div className="grid grid-cols-6 gap-1">
                {quickLanguages.map((opt) => {
                  const isSelected = opt.code === language;
                  return (
                    <button
                      key={opt.code}
                      type="button"
                      onClick={() => {
                        setLanguage(opt.code);
                        setIsOpen(false);
                        setSearch('');
                      }}
                      className={`py-1.5 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[10px] font-black transition-all cursor-pointer border ${
                        isSelected
                          ? 'bg-[#ffce00] text-black border-[#ffce00] shadow-sm'
                          : 'bg-white/5 hover:bg-white/15 text-neutral-200 border-white/10'
                      }`}
                      title={opt.nativeName}
                    >
                      <span className="text-sm leading-none">{opt.flag}</span>
                      <span className="uppercase leading-none">{opt.code}</span>
                    </button>
                  );
                })}
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search 20 languages..."
                  className="w-full bg-black/70 border border-white/15 rounded-xl pl-8 pr-2.5 py-2 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-[#ffce00]"
                />
              </div>

              <button
                type="button"
                onClick={() => {
                  resetToAuto();
                  setIsOpen(false);
                  setSearch('');
                }}
                className={`w-full flex items-center justify-between px-2.5 py-2 rounded-xl text-[11px] font-bold transition-colors cursor-pointer ${
                  isAutoMode
                    ? 'bg-[#ffce00]/15 text-[#ffce00] border border-[#ffce00]/40'
                    : 'bg-white/5 hover:bg-white/10 text-neutral-300 border border-white/10'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 shrink-0 text-[#ffce00]" />
                  <span>Auto (Country / Browser)</span>
                </span>
                {isAutoMode && <Check className="w-3.5 h-3.5 shrink-0" />}
              </button>
            </div>

            {/* Full Language List */}
            <div className="max-h-64 overflow-y-auto p-1.5 space-y-0.5" role="listbox">
              {filtered.map((opt) => {
                const isSelected = opt.code === language;
                return (
                  <button
                    key={opt.code}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      setLanguage(opt.code);
                      setIsOpen(false);
                      setSearch('');
                    }}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left text-xs transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[#ffce00] text-black font-extrabold'
                        : 'text-neutral-200 hover:bg-white/10 font-semibold'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <span className="text-base leading-none shrink-0">{opt.flag}</span>
                      <span className="truncate">
                        {opt.nativeName}
                        {opt.nativeName !== opt.englishName && (
                          <span
                            className={`ml-1.5 text-[10px] font-medium ${
                              isSelected ? 'text-black/75' : 'text-neutral-400'
                            }`}
                          >
                            ({opt.englishName})
                          </span>
                        )}
                      </span>
                    </span>
                    {isSelected && <Check className="w-4 h-4 shrink-0" />}
                  </button>
                );
              })}

              {filtered.length === 0 && (
                <p className="text-center text-[11px] text-neutral-400 py-4">
                  No matching language found.
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
