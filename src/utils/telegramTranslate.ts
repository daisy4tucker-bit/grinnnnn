export interface TranslationResult {
  isNonEnglish: boolean;
  detectedLanguage: string;
  translatedText: string;
  originalText: string;
}

export interface OutboundTranslationResult {
  targetLanguage: string;
  originalEnglishText: string;
  translatedText: string;
}

export interface TelegramAdminReplyEvent {
  seq: number;
  id: string;
  profileId: string;
  profileName: string;
  text: string;
  originalEnglishText: string;
  targetLanguage: string;
  translatedFromEnglish: boolean;
  timestamp: string;
  viaTelegramBot: true;
}

export interface TelegramNotifyPayload {
  profileId: string;
  profileName: string;
  senderRole: 'visitor' | 'escort';
  eventKind?: 'chat' | 'report';
  text?: string;
  originalEnglishText?: string;
  targetLanguage?: string;
  timestamp?: string;
  tapType?: string;
  mediaType?: string;
  isLocation?: boolean;
  locationName?: string;
}

export interface TelegramNotifyResponse {
  translation: TranslationResult | null;
  translationError?: string;
  telegram: {
    configured: boolean;
    sent: boolean;
    messageId?: number;
    error?: string;
  };
}

export interface TelegramStatusResponse {
  configured: boolean;
  translationReady: boolean;
  activeLanguageThreads?: number;
}

export async function notifyAdminTelegramAndTranslate(
  payload: TelegramNotifyPayload
): Promise<TelegramNotifyResponse | null> {
  try {
    const res = await fetch('/api/telegram/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as TelegramNotifyResponse;
  } catch {
    return null;
  }
}

async function parseJsonSafely<T>(res: Response, fallbackError: string): Promise<T> {
  const raw = await res.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const serverErr = parsed && typeof parsed.error === 'string' ? parsed.error : '';
    throw new Error(serverErr || `${fallbackError} (HTTP ${res.status})`);
  }

  if (!parsed) {
    throw new Error(`${fallbackError}: unexpected response from server.`);
  }

  return parsed as T;
}

export async function translateTextToEnglish(text: string): Promise<TranslationResult> {
  const res = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  return parseJsonSafely<TranslationResult>(res, 'Translation request failed');
}

export async function translateEnglishToTargetLanguage(
  text: string,
  targetLanguage: string
): Promise<OutboundTranslationResult> {
  const res = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, targetLanguage }),
  });
  return parseJsonSafely<OutboundTranslationResult>(res, 'Outbound translation request failed');
}

export async function getTelegramBotStatus(): Promise<TelegramStatusResponse> {
  try {
    const res = await fetch('/api/telegram/status');
    if (!res.ok) {
      return { configured: false, translationReady: false };
    }
    return (await res.json()) as TelegramStatusResponse;
  } catch {
    return { configured: false, translationReady: false };
  }
}

export async function sendTestTelegramTranslation(
  sampleText: string,
  adminEnglishReply?: string
): Promise<{
  translation: TranslationResult;
  replyTranslation: OutboundTranslationResult | null;
  telegram: { configured: boolean; sent: boolean; error?: string };
}> {
  const res = await fetch('/api/telegram/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sampleText, adminEnglishReply }),
  });
  return parseJsonSafely(res, 'Test translation failed');
}

/**
 * Subscribes to live admin replies sent from the Telegram bot (already translated into the client's language).
 * Uses SSE with automatic catch-up via /api/telegram/replies.
 */
export function subscribeToTelegramAdminReplies(
  onReply: (reply: TelegramAdminReplyEvent) => void
): () => void {
  if (typeof window === 'undefined') return () => {};

  let lastSeq = 0;
  let closed = false;
  let eventSource: EventSource | null = null;
  const seenIds = new Set<string>();

  const deliver = (reply: TelegramAdminReplyEvent) => {
    if (!reply || !reply.id || seenIds.has(reply.id)) return;
    seenIds.add(reply.id);
    if (typeof reply.seq === 'number' && reply.seq > lastSeq) {
      lastSeq = reply.seq;
    }
    onReply(reply);
  };

  const catchUp = async () => {
    try {
      const res = await fetch(`/api/telegram/replies?since=${lastSeq}`);
      if (!res.ok) return;
      const data = (await res.json()) as { replies?: TelegramAdminReplyEvent[]; latestSeq?: number };
      if (Array.isArray(data.replies)) {
        for (const item of data.replies) {
          deliver(item);
        }
      }
      if (typeof data.latestSeq === 'number' && data.latestSeq > lastSeq) {
        lastSeq = data.latestSeq;
      }
    } catch {
      // ignore transient network errors
    }
  };

  const connect = () => {
    if (closed || typeof EventSource === 'undefined') return;
    eventSource = new EventSource('/api/telegram/events');
    eventSource.addEventListener('telegram_reply', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as TelegramAdminReplyEvent;
        deliver(parsed);
      } catch {
        // ignore malformed payload
      }
    });
    eventSource.addEventListener('connected', () => {
      void catchUp();
    });
  };

  connect();

  return () => {
    closed = true;
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  };
}
