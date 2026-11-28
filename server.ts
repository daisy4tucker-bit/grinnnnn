import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MAX_TEXT_LENGTH = 4000;
const MAX_TRACKED_MESSAGES = 500;
const MAX_REPLY_HISTORY = 200;
const TELEGRAM_TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]{20,}$/;

interface TranslationResult {
  isNonEnglish: boolean;
  detectedLanguage: string;
  translatedText: string;
  originalText: string;
}

interface OutboundTranslationResult {
  targetLanguage: string;
  originalEnglishText: string;
  translatedText: string;
}

interface TelegramDeliveryResult {
  configured: boolean;
  sent: boolean;
  messageId?: number;
  error?: string;
}

interface ThreadLanguageContext {
  profileId: string;
  profileName: string;
  userLanguage: string;
  isNonEnglish: boolean;
  updatedAt: number;
}

interface TelegramAdminReplyEvent {
  seq: number;
  id: string;
  profileId: string;
  profileName: string;
  text: string; // Delivered to user in their language
  originalEnglishText: string; // What the admin typed in English on Telegram
  targetLanguage: string;
  translatedFromEnglish: boolean;
  timestamp: string;
  viaTelegramBot: true;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: {
      id: number;
      is_bot?: boolean;
      first_name?: string;
    };
    chat?: {
      id: number | string;
    };
    text?: string;
    reply_to_message?: {
      message_id: number;
      text?: string;
    };
  };
}

// Bounded in-memory context stores for mapping Telegram admin replies back to user language & thread
const profileLanguageMap = new Map<string, ThreadLanguageContext>();
const telegramMessageContext = new Map<number, ThreadLanguageContext>();
let latestVisitorContext: ThreadLanguageContext | null = null;

// Real-time queue & SSE subscribers for delivering translated Telegram bot replies to the web app
let nextReplySeq = 1;
const telegramReplyEvents: TelegramAdminReplyEvent[] = [];
const sseClients = new Set<Response>();

function rememberThreadContext(ctx: ThreadLanguageContext, telegramMessageId?: number) {
  profileLanguageMap.set(ctx.profileId, ctx);
  latestVisitorContext = ctx;

  if (typeof telegramMessageId === 'number') {
    telegramMessageContext.set(telegramMessageId, ctx);
    if (telegramMessageContext.size > MAX_TRACKED_MESSAGES) {
      const oldestKey = telegramMessageContext.keys().next().value;
      if (oldestKey !== undefined) {
        telegramMessageContext.delete(oldestKey);
      }
    }
  }
}

function publishTelegramReply(reply: Omit<TelegramAdminReplyEvent, 'seq'>): TelegramAdminReplyEvent {
  const event: TelegramAdminReplyEvent = {
    seq: nextReplySeq++,
    ...reply,
  };
  telegramReplyEvents.push(event);
  if (telegramReplyEvents.length > MAX_REPLY_HISTORY) {
    telegramReplyEvents.shift();
  }

  const ssePayload = `id: ${event.seq}\nevent: telegram_reply\ndata: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(ssePayload);
    } catch {
      sseClients.delete(client);
    }
  }
  return event;
}

function getGeminiApiKey(): string {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.API_KEY,
    process.env.GOOGLE_API_KEY,
  ];
  for (const raw of candidates) {
    const cleaned = raw?.trim();
    if (cleaned && cleaned !== 'MY_GEMINI_API_KEY') {
      return cleaned;
    }
  }
  return '';
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function escapeTelegramHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function sanitizeString(value: unknown, maxLen = MAX_TEXT_LENGTH): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Detects whether the given text is in a language other than English
 * and translates it to natural, accurate English using Gemini.
 */
async function detectAndTranslateToEnglish(text: string): Promise<TranslationResult> {
  const cleaned = text.trim();
  if (!cleaned) {
    return {
      isNonEnglish: false,
      detectedLanguage: 'English',
      translatedText: '',
      originalText: '',
    };
  }

  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured yet. Please add or select GEMINI_API_KEY in Settings > Secrets and click Apply.');
  }

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `Analyze the following message and translate it to English if it is in any language other than English (or contains non-English sentences/phrases).\n\nMessage:\n${cleaned}`,
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      systemInstruction:
        'You are a precise real-time translator for an admin messaging desk. ' +
        'Detect the primary language of the message. ' +
        'If the message is written in English (even with slang, emojis, abbreviations, or typos), set isNonEnglish to false, detectedLanguage to "English", and englishTranslation to the exact original message. ' +
        'If the message is in any language other than English (or mixes another language with English so an English-only reader needs translation), set isNonEnglish to true, detectedLanguage to the English name of that language (e.g., "Spanish", "French", "Portuguese", "Arabic", "Russian", "Chinese"), and englishTranslation to an accurate, natural English translation preserving tone and emojis.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          isNonEnglish: {
            type: Type.BOOLEAN,
            description: 'True if the message is in a non-English language or contains non-English phrases requiring translation.',
          },
          detectedLanguage: {
            type: Type.STRING,
            description: 'The detected language name in English (e.g. English, Spanish, French, Portuguese).',
          },
          englishTranslation: {
            type: Type.STRING,
            description: 'Accurate English translation of the message (or the original text if already English).',
          },
        },
        required: ['isNonEnglish', 'detectedLanguage', 'englishTranslation'],
      },
    },
  });

  const rawJson = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawJson) as {
    isNonEnglish?: boolean;
    detectedLanguage?: string;
    englishTranslation?: string;
  };

  const isNonEnglish = Boolean(parsed.isNonEnglish);
  const detectedLanguage =
    typeof parsed.detectedLanguage === 'string' && parsed.detectedLanguage.trim()
      ? parsed.detectedLanguage.trim()
      : isNonEnglish
      ? 'Non-English'
      : 'English';
  const translatedText =
    typeof parsed.englishTranslation === 'string' && parsed.englishTranslation.trim()
      ? parsed.englishTranslation.trim()
      : cleaned;

  return {
    isNonEnglish,
    detectedLanguage,
    translatedText,
    originalText: cleaned,
  };
}

/**
 * Translates an English reply typed by the admin into the client's target language.
 */
async function translateEnglishToLanguage(
  englishText: string,
  targetLanguage: string
): Promise<OutboundTranslationResult> {
  const cleaned = englishText.trim();
  const safeTarget = targetLanguage.trim() || 'English';

  if (!cleaned || safeTarget.toLowerCase() === 'english') {
    return {
      targetLanguage: safeTarget,
      originalEnglishText: cleaned,
      translatedText: cleaned,
    };
  }

  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: `Translate the following English reply naturally into ${safeTarget}. Preserve tone, friendliness, prices/times, and emojis. Return only the translation in JSON.\n\nEnglish reply:\n${cleaned}`,
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      systemInstruction:
        'You are a natural, fluent chat translator. Translate the given English reply into the requested target language so it sounds natural, conversational, and accurate to a native speaker. Do not add commentary or explanations.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          translatedText: {
            type: Type.STRING,
            description: 'The natural translation in the target language.',
          },
        },
        required: ['translatedText'],
      },
    },
  });

  const rawJson = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawJson) as { translatedText?: string };
  const translatedText =
    typeof parsed.translatedText === 'string' && parsed.translatedText.trim()
      ? parsed.translatedText.trim()
      : cleaned;

  return {
    targetLanguage: safeTarget,
    originalEnglishText: cleaned,
    translatedText,
  };
}

function getTelegramConfig(): { botToken: string; chatId: string } | null {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || '';
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID?.trim() || '';
  if (!botToken || !chatId) return null;
  if (!TELEGRAM_TOKEN_REGEX.test(botToken)) return null;
  return { botToken, chatId };
}

async function sendTelegramBotMessage(
  htmlText: string,
  replyToMessageId?: number
): Promise<TelegramDeliveryResult> {
  const config = getTelegramConfig();
  if (!config) {
    return {
      configured: false,
      sent: false,
    };
  }

  try {
    const endpoint = `https://api.telegram.org/bot${config.botToken}/sendMessage`;
    const bodyPayload: Record<string, unknown> = {
      chat_id: config.chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (typeof replyToMessageId === 'number') {
      bodyPayload.reply_to_message_id = replyToMessageId;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyPayload),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      return {
        configured: true,
        sent: false,
        error: `Telegram API returned status ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
      };
    }

    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      result?: { message_id?: number };
    } | null;

    return {
      configured: true,
      sent: true,
      messageId: data?.result?.message_id,
    };
  } catch (err) {
    return {
      configured: true,
      sent: false,
      error: err instanceof Error ? err.message : 'Failed to reach Telegram API',
    };
  }
}

/**
 * Handles an inbound message typed by the admin inside the Telegram Bot.
 * Translates the admin's English reply into the user's detected language and delivers it to the web chat.
 */
async function processIncomingTelegramUpdate(update: TelegramUpdate): Promise<void> {
  const config = getTelegramConfig();
  if (!config) return;

  const msg = update?.message;
  if (!msg || !msg.text || msg.from?.is_bot) return;

  // Strictly authorize only the configured admin chat ID
  if (String(msg.chat?.id ?? '') !== config.chatId) {
    return;
  }

  const adminText = sanitizeString(msg.text);
  if (!adminText) return;

  if (adminText.startsWith('/start') || adminText.startsWith('/help')) {
    await sendTelegramBotMessage(
      `🤖 <b>Admin Translation Bot Active</b>\n\n` +
        `• Non-English client messages are automatically translated into English here.\n` +
        `• Reply to any client message in English and it will be automatically translated back into the client's language and sent to their chat.`,
      msg.message_id
    );
    return;
  }

  // Resolve which provider thread and user language the admin is replying to
  const repliedId = msg.reply_to_message?.message_id;
  const ctx =
    (typeof repliedId === 'number' ? telegramMessageContext.get(repliedId) : undefined) ||
    latestVisitorContext;

  if (!ctx) {
    await sendTelegramBotMessage(
      `⚠️ <b>No active client conversation found yet.</b>\nWait for a client message or reply directly to a client alert message.`,
      msg.message_id
    );
    return;
  }

  const targetLanguage = ctx.userLanguage || 'English';
  const needsTranslation = ctx.isNonEnglish && targetLanguage.toLowerCase() !== 'english';

  let deliveredText = adminText;
  let translatedFromEnglish = false;

  if (needsTranslation) {
    try {
      const translated = await translateEnglishToLanguage(adminText, targetLanguage);
      deliveredText = translated.translatedText;
      translatedFromEnglish = true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Translation failed.';
      await sendTelegramBotMessage(
        `❌ <b>Could not translate your reply to ${escapeTelegramHtml(targetLanguage)}:</b> ${escapeTelegramHtml(errMsg)}`,
        msg.message_id
      );
      return;
    }
  }

  const timeNow = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const replyEvent = publishTelegramReply({
    id: `tg-reply-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    profileId: ctx.profileId,
    profileName: ctx.profileName,
    text: deliveredText,
    originalEnglishText: adminText,
    targetLanguage,
    translatedFromEnglish,
    timestamp: timeNow,
    viaTelegramBot: true,
  });

  // Confirm delivery in Telegram so the admin sees the exact translated message sent to the client
  const confirmationLines = [
    `✅ <b>Sent to client as ${escapeTelegramHtml(ctx.profileName)}</b>`,
    `🕒 <i>${escapeTelegramHtml(replyEvent.timestamp)}</i>`,
  ];

  if (translatedFromEnglish) {
    confirmationLines.push('');
    confirmationLines.push(
      `🌐 <b>Delivered in ${escapeTelegramHtml(targetLanguage)}:</b>\n${escapeTelegramHtml(deliveredText)}`
    );
    confirmationLines.push('');
    confirmationLines.push(`📝 <b>Your English Reply:</b>\n<i>${escapeTelegramHtml(adminText)}</i>`);
  } else {
    confirmationLines.push('');
    confirmationLines.push(`💬 <b>Delivered (English):</b>\n${escapeTelegramHtml(deliveredText)}`);
  }

  const confirmResult = await sendTelegramBotMessage(confirmationLines.join('\n'), msg.message_id);
  if (typeof confirmResult.messageId === 'number') {
    // Allow admin to reply again to the confirmation message to continue the same thread
    telegramMessageContext.set(confirmResult.messageId, ctx);
  }
}

/**
 * Background Telegram getUpdates poller so admin replies from Telegram work automatically
 * even without manually registering a public webhook URL.
 */
function startTelegramReplyPoller() {
  let offset = 0;
  let stopped = false;

  const pollOnce = async () => {
    if (stopped) return;
    const config = getTelegramConfig();
    if (!config) {
      setTimeout(pollOnce, 15000);
      return;
    }

    try {
      const endpoint = `https://api.telegram.org/bot${config.botToken}/getUpdates?timeout=20&offset=${offset}&allowed_updates=${encodeURIComponent(JSON.stringify(['message']))}`;
      const res = await fetch(endpoint);

      if (res.status === 409) {
        // Webhook is actively configured on this bot; pause polling and let /api/telegram/webhook handle updates
        setTimeout(pollOnce, 30000);
        return;
      }

      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean; result?: TelegramUpdate[] };
        if (data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            if (typeof upd.update_id === 'number' && upd.update_id >= offset) {
              offset = upd.update_id + 1;
            }
            await processIncomingTelegramUpdate(upd);
          }
        }
      }
      setTimeout(pollOnce, 1000);
    } catch {
      setTimeout(pollOnce, 5000);
    }
  };

  void pollOnce();
  return () => {
    stopped = true;
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Check Telegram bot configuration status (never exposes secrets)
  app.get('/api/telegram/status', (_req: Request, res: Response) => {
    const config = getTelegramConfig();
    res.json({
      configured: Boolean(config),
      translationReady: Boolean(getGeminiApiKey()),
      activeLanguageThreads: profileLanguageMap.size,
    });
  });

  // Translate any text:
  // - If targetLanguage is provided (and not English): translates English -> targetLanguage
  // - Otherwise: detects language and translates non-English -> English
  app.post('/api/translate', async (req: Request, res: Response) => {
    try {
      const text = sanitizeString(req.body?.text);
      const targetLanguage = sanitizeString(req.body?.targetLanguage, 60);
      if (!text) {
        res.status(400).json({ error: 'Text is required for translation.' });
        return;
      }

      if (targetLanguage && targetLanguage.toLowerCase() !== 'english') {
        const outbound = await translateEnglishToLanguage(text, targetLanguage);
        res.json(outbound);
        return;
      }

      const result = await detectAndTranslateToEnglish(text);
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Translation failed.';
      const statusCode = !getGeminiApiKey() ? 400 : 500;
      res.status(statusCode).json({ error: message });
    }
  });

  // Country ISO-2 code -> primary language code map for automatic visitor localization
  const COUNTRY_TO_LANGUAGE: Record<string, string> = {
    US: 'en', GB: 'en', CA: 'en', AU: 'en', NZ: 'en', IE: 'en', ZA: 'en', NG: 'en', GH: 'en', KE: 'en', SG: 'en', JM: 'en',
    ES: 'es', MX: 'es', AR: 'es', CO: 'es', CL: 'es', PE: 'es', VE: 'es', EC: 'es', GT: 'es', CU: 'es', DO: 'es', BO: 'es', HN: 'es', PY: 'es', SV: 'es', NI: 'es', CR: 'es', PA: 'es', UY: 'es', PR: 'es',
    FR: 'fr', MC: 'fr', BE: 'fr', LU: 'fr', SN: 'fr', CI: 'fr', CM: 'fr', ML: 'fr', BF: 'fr', NE: 'fr', CD: 'fr', CG: 'fr', MG: 'fr', HT: 'fr',
    BR: 'pt', PT: 'pt', AO: 'pt', MZ: 'pt', CV: 'pt',
    DE: 'de', AT: 'de', CH: 'de', LI: 'de',
    IT: 'it', SM: 'it', VA: 'it',
    SA: 'ar', AE: 'ar', EG: 'ar', MA: 'ar', DZ: 'ar', TN: 'ar', IQ: 'ar', JO: 'ar', KW: 'ar', QA: 'ar', OM: 'ar', BH: 'ar', LB: 'ar', LY: 'ar', SD: 'ar', YE: 'ar',
    RU: 'ru', BY: 'ru', KZ: 'ru', KG: 'ru',
    CN: 'zh', TW: 'zh', HK: 'zh', MO: 'zh',
    JP: 'ja',
    KR: 'ko',
    IN: 'hi',
    TR: 'tr', CY: 'tr',
    NL: 'nl', SR: 'nl',
    PL: 'pl',
    TH: 'th',
    VN: 'vi',
    ID: 'id',
    UA: 'uk',
    IL: 'he',
  };

  const SUPPORTED_SITE_LANGS = new Set([
    'en', 'es', 'fr', 'pt', 'de', 'it', 'ar', 'ru', 'zh', 'ja', 'ko', 'hi', 'tr', 'nl', 'pl', 'th', 'vi', 'id', 'uk', 'he',
  ]);

  const MAX_SITE_CACHE_ENTRIES = 10000;
  const siteTranslationCache = new Map<string, string>();

  function getCachedSiteTranslation(langCode: string, text: string): string | undefined {
    return siteTranslationCache.get(`${langCode}::${text}`);
  }

  function setCachedSiteTranslation(langCode: string, text: string, translated: string) {
    const key = `${langCode}::${text}`;
    siteTranslationCache.set(key, translated);
    if (siteTranslationCache.size > MAX_SITE_CACHE_ENTRIES) {
      const oldestKey = siteTranslationCache.keys().next().value;
      if (oldestKey !== undefined) {
        siteTranslationCache.delete(oldestKey);
      }
    }
  }

  function parseAcceptLanguage(header: string | undefined): string | null {
    if (!header) return null;
    const candidates = header
      .split(',')
      .map((part) => {
        const [tagPart, ...params] = part.trim().split(';');
        const qParam = params.find((p) => p.trim().startsWith('q='));
        const q = qParam ? parseFloat(qParam.trim().slice(2)) : 1;
        const primary = tagPart.trim().toLowerCase().split('-')[0];
        return { primary, q: Number.isFinite(q) ? q : 0 };
      })
      .sort((a, b) => b.q - a.q);

    for (const c of candidates) {
      if (SUPPORTED_SITE_LANGS.has(c.primary)) {
        return c.primary;
      }
    }
    return null;
  }

  // Detect visitor country and browser language preference from request headers
  app.get('/api/locale/detect', (req: Request, res: Response) => {
    const countryHeaderCandidates = [
      req.headers['x-appengine-country'],
      req.headers['cf-ipcountry'],
      req.headers['x-vercel-ip-country'],
      req.headers['x-country-code'],
      req.headers['x-geo-country'],
      req.headers['fastly-client-country'],
      req.headers['x-cloudfront-viewer-country'],
    ];

    let countryCode: string | null = null;
    for (const raw of countryHeaderCandidates) {
      const val = (Array.isArray(raw) ? raw[0] : raw || '').trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(val) && val !== 'ZZ' && val !== 'XX' && val !== 'T1') {
        countryCode = val;
        break;
      }
    }

    const countryLanguage = countryCode ? COUNTRY_TO_LANGUAGE[countryCode] || null : null;
    const acceptLangHeader = Array.isArray(req.headers['accept-language'])
      ? req.headers['accept-language'][0]
      : req.headers['accept-language'];
    const browserLanguage = parseAcceptLanguage(acceptLangHeader);

    let recommendedLanguage = 'en';
    let source: 'country' | 'browser' | 'default' = 'default';

    if (countryLanguage && countryLanguage !== 'en') {
      recommendedLanguage = countryLanguage;
      source = 'country';
    } else if (browserLanguage && browserLanguage !== 'en') {
      recommendedLanguage = browserLanguage;
      source = 'browser';
    } else if (countryLanguage) {
      recommendedLanguage = countryLanguage;
      source = 'country';
    } else if (browserLanguage) {
      recommendedLanguage = browserLanguage;
      source = 'browser';
    }

    res.json({
      countryCode,
      countryLanguage,
      browserLanguage,
      recommendedLanguage,
      source,
    });
  });

  // Batch-translate website UI strings and profile copy into the visitor's target language
  app.post('/api/translate/batch', async (req: Request, res: Response) => {
    try {
      const targetCode = sanitizeString(req.body?.targetCode, 10).toLowerCase();
      const targetLanguage = sanitizeString(req.body?.targetLanguage, 60);
      const rawStrings = Array.isArray(req.body?.strings) ? req.body.strings : [];

      if (!targetCode || !targetLanguage || !SUPPORTED_SITE_LANGS.has(targetCode)) {
        res.status(400).json({ error: 'Valid targetCode and targetLanguage are required.' });
        return;
      }

      const uniqueStrings: string[] = [];
      const seen = new Set<string>();
      for (const item of rawStrings) {
        if (typeof item !== 'string') continue;
        const cleaned = item.trim().slice(0, 1200);
        if (!cleaned || seen.has(cleaned)) continue;
        seen.add(cleaned);
        uniqueStrings.push(cleaned);
        if (uniqueStrings.length >= 60) break;
      }

      if (uniqueStrings.length === 0 || targetCode === 'en') {
        const passthrough: Record<string, string> = {};
        for (const s of uniqueStrings) passthrough[s] = s;
        res.json({ targetCode, targetLanguage, translations: passthrough });
        return;
      }

      const translations: Record<string, string> = {};
      const missing: string[] = [];

      for (const str of uniqueStrings) {
        const cached = getCachedSiteTranslation(targetCode, str);
        if (cached) {
          translations[str] = cached;
        } else {
          missing.push(str);
        }
      }

      if (missing.length > 0) {
        const ai = getGeminiClient();
        if (!ai) {
          res.status(503).json({
            error: 'Translation service is unavailable.',
            translations,
          });
          return;
        }

        const numberedPayload = missing.map((text, idx) => ({ id: idx, text }));

        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents:
            `Translate each UI or profile string below from English into natural, idiomatic ${targetLanguage} (locale code: ${targetCode}).\n` +
            `Rules:\n` +
            `- Preserve brand names ("Grindr", "Grindr LLC", "Grindr Web", "RentMen", "PrEP", "SSL"), usernames, emails, URLs, numbers, units, and emojis.\n` +
            `- Keep UI labels concise so buttons and badges fit cleanly.\n` +
            `- Return an array with the exact same "id" for every item.\n\n` +
            `Input JSON:\n${JSON.stringify(numberedPayload)}`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'You are a professional website localization engine. Translate every input item accurately and naturally into the target language without adding explanations or altering brand names.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                items: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.INTEGER },
                      translated: { type: Type.STRING },
                    },
                    required: ['id', 'translated'],
                  },
                },
              },
              required: ['items'],
            },
          },
        });

        const rawJson = (response.text ?? '{}').trim();
        const parsed = JSON.parse(rawJson) as {
          items?: Array<{ id?: number; translated?: string }>;
        };

        if (Array.isArray(parsed.items)) {
          for (const item of parsed.items) {
            if (
              typeof item.id === 'number' &&
              item.id >= 0 &&
              item.id < missing.length &&
              typeof item.translated === 'string' &&
              item.translated.trim()
            ) {
              const original = missing[item.id];
              const translated = item.translated.trim();
              translations[original] = translated;
              setCachedSiteTranslation(targetCode, original, translated);
            }
          }
        }
      }

      res.json({
        targetCode,
        targetLanguage,
        translations,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Batch translation failed.';
      const statusCode = !getGeminiApiKey() ? 503 : 500;
      res.status(statusCode).json({ error: message });
    }
  });

  // Auto-translate non-English messages to English and forward to the admin Telegram bot
  app.post('/api/telegram/notify', async (req: Request, res: Response) => {
    try {
      const profileId = sanitizeString(req.body?.profileId, 120) || 'default';
      const profileName = sanitizeString(req.body?.profileName, 120) || 'Provider';
      const senderRole = req.body?.senderRole === 'escort' ? 'escort' : 'visitor';
      const eventKind = sanitizeString(req.body?.eventKind, 40) || 'chat';
      const text = sanitizeString(req.body?.text);
      const originalEnglishText = sanitizeString(req.body?.originalEnglishText);
      const targetLanguage = sanitizeString(req.body?.targetLanguage, 60);
      const timestamp =
        sanitizeString(req.body?.timestamp, 40) ||
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const tapType = sanitizeString(req.body?.tapType, 40);
      const mediaType = sanitizeString(req.body?.mediaType, 40);
      const isLocation = Boolean(req.body?.isLocation);
      const locationName = sanitizeString(req.body?.locationName, 160);

      let translation: TranslationResult | null = null;
      let translationError: string | undefined;

      if (text) {
        try {
          translation = await detectAndTranslateToEnglish(text);
        } catch (err) {
          translationError = err instanceof Error ? err.message : 'Translation failed.';
        }
      }

      const lines: string[] = [];
      if (eventKind === 'report') {
        lines.push(`🚩 <b>New Profile Report</b> · ${escapeTelegramHtml(profileName)}`);
      } else if (senderRole === 'visitor') {
        lines.push(`📩 <b>New Client Message → ${escapeTelegramHtml(profileName)}</b>`);
      } else {
        lines.push(`📤 <b>Provider Proxy Reply (${escapeTelegramHtml(profileName)})</b>`);
      }
      lines.push(`🕒 <i>${escapeTelegramHtml(timestamp)}</i>`);

      if (tapType) {
        lines.push(`🔥 <b>Action:</b> Sent a ${escapeTelegramHtml(tapType)} tap`);
      } else if (isLocation) {
        lines.push(`📍 <b>Location:</b> ${escapeTelegramHtml(locationName || 'Nearby Location')}`);
      } else if (mediaType === 'image') {
        lines.push(`📷 <b>Media:</b> Photo shared`);
      } else if (mediaType === 'video') {
        lines.push(`🎥 <b>Media:</b> Video shared`);
      }

      if (text) {
        if (senderRole === 'escort' && originalEnglishText && targetLanguage) {
          lines.push('');
          lines.push(
            `🌐 <b>Sent in ${escapeTelegramHtml(targetLanguage)}:</b>\n${escapeTelegramHtml(text)}`
          );
          lines.push('');
          lines.push(`📝 <b>Admin English:</b>\n<i>${escapeTelegramHtml(originalEnglishText)}</i>`);
        } else if (translation && translation.isNonEnglish) {
          lines.push('');
          lines.push(
            `🌐 <b>English Translation (${escapeTelegramHtml(translation.detectedLanguage)} → English):</b>\n${escapeTelegramHtml(translation.translatedText)}`
          );
          lines.push('');
          lines.push(
            `📝 <b>Original (${escapeTelegramHtml(translation.detectedLanguage)}):</b>\n<i>${escapeTelegramHtml(text)}</i>`
          );
          if (senderRole === 'visitor') {
            lines.push('');
            lines.push(
              `↩️ <i>Reply to this message in English to auto-translate &amp; respond in ${escapeTelegramHtml(translation.detectedLanguage)}.</i>`
            );
          }
        } else {
          lines.push('');
          lines.push(`💬 <b>Message:</b>\n${escapeTelegramHtml(text)}`);
          if (senderRole === 'visitor') {
            lines.push('');
            lines.push(`↩️ <i>Reply to this message in English to respond directly to the client.</i>`);
          }
        }
      }

      const telegram = await sendTelegramBotMessage(lines.join('\n'));

      // Track the visitor's language so admin replies from Telegram automatically translate back
      if (senderRole === 'visitor' && eventKind !== 'report') {
        const existing = profileLanguageMap.get(profileId);
        const resolvedLanguage =
          translation && text
            ? translation.detectedLanguage
            : existing?.userLanguage || 'English';
        const resolvedIsNonEnglish =
          translation && text
            ? translation.isNonEnglish
            : existing?.isNonEnglish || false;

        rememberThreadContext(
          {
            profileId,
            profileName,
            userLanguage: resolvedLanguage,
            isNonEnglish: resolvedIsNonEnglish,
            updatedAt: Date.now(),
          },
          telegram.messageId
        );
      }

      res.json({
        translation,
        translationError,
        telegram,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to process notification.';
      res.status(500).json({ error: message });
    }
  });

  // Optional Telegram Webhook endpoint (verifies optional secret token + strict admin chat_id)
  app.post('/api/telegram/webhook', async (req: Request, res: Response) => {
    const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const receivedSecret = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      if (!receivedSecret || !timingSafeEqualString(receivedSecret, expectedSecret)) {
        res.status(401).json({ error: 'Unauthorized webhook request.' });
        return;
      }
    }

    try {
      const update = req.body as TelegramUpdate;
      await processIncomingTelegramUpdate(update);
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Webhook processing failed.';
      res.status(500).json({ error: message });
    }
  });

  // Real-time SSE stream pushing translated admin replies from Telegram bot into the web app
  app.get('/api/telegram/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    sseClients.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // Fetch any Telegram bot replies since a sequence number (for reconnect safety)
  app.get('/api/telegram/replies', (req: Request, res: Response) => {
    const since = Number(req.query.since) || 0;
    const replies = telegramReplyEvents.filter((ev) => ev.seq > since);
    res.json({ replies, latestSeq: nextReplySeq - 1 });
  });

  // Test endpoint for admin console to test BOTH inbound (User -> English) and outbound (Admin English -> User Language)
  app.post('/api/telegram/test', async (req: Request, res: Response) => {
    try {
      const sampleText =
        sanitizeString(req.body?.sampleText) || 'Hola, ¿estás disponible esta noche para una cita?';
      const adminEnglishReply = sanitizeString(req.body?.adminEnglishReply);

      const translation = await detectAndTranslateToEnglish(sampleText);

      let replyTranslation: OutboundTranslationResult | null = null;
      if (adminEnglishReply) {
        replyTranslation = await translateEnglishToLanguage(
          adminEnglishReply,
          translation.detectedLanguage
        );
      }

      const lines = [
        `✅ <b>Admin Telegram Bot Bidirectional Translation Test</b>`,
        `🕒 <i>${escapeTelegramHtml(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</i>`,
        '',
      ];

      if (translation.isNonEnglish) {
        lines.push(
          `📩 <b>Client (${escapeTelegramHtml(translation.detectedLanguage)} → English):</b>\n${escapeTelegramHtml(translation.translatedText)}`
        );
        lines.push(`<i>Original: ${escapeTelegramHtml(sampleText)}</i>`);
      } else {
        lines.push(`📩 <b>Client (English):</b>\n${escapeTelegramHtml(sampleText)}`);
      }

      if (replyTranslation) {
        lines.push('');
        lines.push(
          `📤 <b>Admin Reply (English → ${escapeTelegramHtml(replyTranslation.targetLanguage)}):</b>\n${escapeTelegramHtml(replyTranslation.translatedText)}`
        );
        lines.push(`<i>Admin English: ${escapeTelegramHtml(replyTranslation.originalEnglishText)}</i>`);
      }

      const telegram = await sendTelegramBotMessage(lines.join('\n'));
      res.json({ translation, replyTranslation, telegram });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Test translation failed.';
      const statusCode = !getGeminiApiKey() ? 400 : 500;
      res.status(statusCode).json({ error: message });
    }
  });

  // Guarantee unmatched /api/* endpoints return JSON instead of falling through to SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
    startTelegramReplyPoller();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
