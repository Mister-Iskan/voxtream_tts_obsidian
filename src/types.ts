import { isLanguageCode, LanguageCode } from "./languages";

export interface TtsSettings {
  dictorEnabled: boolean;
  preload: boolean;
  pythonCommand: string;
  uiLanguage: LanguageCode | "auto";
  language: LanguageCode | "auto";
  voice: "male" | "female" | "custom";
  voiceFile: string;
  cleanup: boolean;
  idleMinutes: number;
  speakingRate: number;
  playbackRate: number;
  volume: number;
  showSpeakerStatus: boolean;
}

export interface AudioQueueItem {
  requestId: string;
  sentenceIndex: number;
  bytes: Uint8Array;
  sampleRate: number;
}

export type SpeakerState = "idle" | "loading" | "speaking" | "paused";
export type ModelState = "cold" | "warming" | "warm" | "interrupted";

export const IDLE_MINUTES = [5, 10, 15, 30, 60];
export const SPEAKING_RATE = { min: 2, max: 6, step: 0.1, default: 4 };
export const PLAYBACK_RATE = { min: 1, max: 2, step: 0.05 };
export const PLAYBACK_RATE_PRESETS = [1, 1.15, 1.3, 1.5, 1.75, 2];
export const VOLUME_PRESETS = [1, 0.8, 0.6, 0.4, 0.2];

export const DEFAULT_SETTINGS: TtsSettings = {
  dictorEnabled: true,
  preload: false,
  pythonCommand: "",
  uiLanguage: "auto",
  language: "auto",
  voice: "male",
  voiceFile: "",
  cleanup: true,
  idleMinutes: IDLE_MINUTES[0],
  speakingRate: SPEAKING_RATE.default,
  playbackRate: 1,
  volume: 1,
  showSpeakerStatus: true
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isVoiceFileName(name: unknown): name is string {
  return typeof name === "string" && /^[^/\\\0]+\.mp3$/i.test(name);
}

function finiteInRange(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && value >= min && value <= max ? value : fallback;
}

export function clampPlaybackRate(rate: unknown): number {
  return typeof rate === "number" && Number.isFinite(rate)
    ? Math.max(PLAYBACK_RATE.min, Math.min(PLAYBACK_RATE.max, rate)) : PLAYBACK_RATE.min;
}

export function readSettings(value: unknown): TtsSettings {
  const saved = isRecord(value) ? value : {};
  return {
    dictorEnabled: typeof saved.dictorEnabled === "boolean" ? saved.dictorEnabled : DEFAULT_SETTINGS.dictorEnabled,
    preload: saved.preload === true,
    pythonCommand: DEFAULT_SETTINGS.pythonCommand,
    uiLanguage: isLanguageCode(saved.uiLanguage) ? saved.uiLanguage : DEFAULT_SETTINGS.uiLanguage,
    language: isLanguageCode(saved.language) ? saved.language : DEFAULT_SETTINGS.language,
    voice: saved.voice === "female" || saved.voice === "custom" ? saved.voice : DEFAULT_SETTINGS.voice,
    voiceFile: isVoiceFileName(saved.voiceFile) ? saved.voiceFile : DEFAULT_SETTINGS.voiceFile,
    cleanup: typeof saved.cleanup === "boolean" ? saved.cleanup : DEFAULT_SETTINGS.cleanup,
    idleMinutes: typeof saved.idleMinutes === "number" && IDLE_MINUTES.includes(saved.idleMinutes)
      ? saved.idleMinutes : DEFAULT_SETTINGS.idleMinutes,
    speakingRate: finiteInRange(saved.speakingRate, SPEAKING_RATE.min, SPEAKING_RATE.max, DEFAULT_SETTINGS.speakingRate),
    playbackRate: clampPlaybackRate(saved.playbackRate),
    volume: finiteInRange(saved.volume, 0, 1, DEFAULT_SETTINGS.volume),
    showSpeakerStatus: typeof saved.showSpeakerStatus === "boolean" ? saved.showSpeakerStatus : DEFAULT_SETTINGS.showSpeakerStatus
  };
}
