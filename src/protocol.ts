import type { LanguageCode } from "./languages";
import { AudioQueueItem, isRecord, TtsSettings } from "./types";

export const MAX_EVENT_BYTES = 256 * 1024 + 4096;
export const STREAM_VERSION = 2;
const MAX_INPUT_BYTES = 192 * 1024;
const MAX_PACKET_MS = 960;

export interface SpeakInput extends Pick<TtsSettings, "cleanup" | "speakingRate" | "pythonCommand"> {
  language: LanguageCode;
  id: string;
  pluginDirectory: string;
  deviceDirectory?: string;
  voice: string;
  text: string;
}

export type ControlMessage =
  | { action: "cancel" | "consumed"; id: string }
  | { action: "skip"; id: string; sentenceIndex: number };

type BridgeEvent =
  | { event: "started"; totalSentences: number }
  | { event: "ready"; windowPackets: number }
  | { event: "audio"; packet: AudioQueueItem }
  | { event: "completed" }
  | { event: "error"; error: string };

export function encodeSpeak({ id, text, language, voice, cleanup, speakingRate }: SpeakInput): string {
  const params = { text, language, voice, cleanup, speakingRate, audioMode: "pcm", streamVersion: STREAM_VERSION };
  const line = JSON.stringify({ action: "speak", id, params }) + "\n";
  if (Buffer.byteLength(line) > MAX_INPUT_BYTES) {
    throw new Error("Выделение слишком большое. Попробуйте выбрать меньший фрагмент.");
  }
  return line;
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function invalidEvent(): Error {
  return new Error("VoXtream3 прислал некорректное событие.");
}

export function parseBridgeEvent(
  line: string, session: { id: string; totalSentences: number | null } | null
): BridgeEvent | Error | null {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return invalidEvent();
  }
  if (!isRecord(data) || typeof data.id !== "string") return invalidEvent();
  if (!session || data.id !== session.id) return null;

  const total = session.totalSentences;
  switch (data.event) {
    case "started":
      if (total !== null) return new Error("VoXtream3 прислал повторное начало синтеза.");
      return integer(data.totalSentences, 1) ? { event: "started", totalSentences: data.totalSentences } : invalidEvent();
    case "ready":
      if (total === null || data.streamVersion !== STREAM_VERSION || !integer(data.windowPackets, 1, 32)) {
        return invalidEvent();
      }
      return { event: "ready", windowPackets: data.windowPackets };
    case "audio": {
      if (total === null) return new Error("VoXtream3 прислал аудио до начала синтеза.");
      const { sentenceIndex, sampleRate, audioBase64 } = data;
      if (data.mimeType !== "audio/pcm" || data.channels !== 1 || data.sampleFormat !== "s16le"
        || !integer(sentenceIndex, 0) || !integer(sampleRate, 8_000, 96_000)
        || typeof audioBase64 !== "string" || audioBase64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) {
        return invalidEvent();
      }
      const maxBytes = Math.floor(sampleRate * MAX_PACKET_MS / 1000) * 2;
      const bytes = Buffer.from(audioBase64, "base64");
      if (sentenceIndex >= total || !bytes.length || bytes.length % 2 || bytes.length > maxBytes) {
        return new Error("VoXtream3 прислал повреждённый PCM-пакет.");
      }
      return { event: "audio", packet: { requestId: data.id, sentenceIndex, sampleRate, bytes } };
    }
    case "completed":
      if (total === null) return new Error("VoXtream3 прислал завершение до начала синтеза.");
      return { event: "completed" };
    case "error":
      return typeof data.error === "string" && data.error.length <= 1024 ? { event: "error", error: data.error } : invalidEvent();
    default:
      return invalidEvent();
  }
}
