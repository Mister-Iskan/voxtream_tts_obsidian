import type { UiText } from "./i18n";
import { UiError } from "./messages";
import { PcmPlayer } from "./pcm-player";
import { createSpeakerStatus } from "./status-bar";
import { AudioQueueItem, ModelState, PLAYBACK_RATE_PRESETS, SpeakerState, TtsSettings, VOLUME_PRESETS } from "./types";

interface PlaybackControls {
  play: () => void;
  stop: () => void;
  unload: () => void;
  error: (message: Error) => void;
  consumed: (id: string) => void;
  paused: (id: string, paused: boolean) => void;
  skip: (id: string, index: number) => void;
  change: (settings: Pick<TtsSettings, "playbackRate"> | Pick<TtsSettings, "volume">) => void;
}

function nextPreset(presets: number[], value: number): number {
  const index = presets.findIndex((preset) => Math.abs(preset - value) < 0.001);
  return presets[(index + 1) % presets.length];
}

export class PlaybackController {
  private readonly player: PcmPlayer;
  private outputTimer?: ReturnType<typeof setTimeout>;
  private panel?: ReturnType<typeof createSpeakerStatus>;
  private session: { id: string; total: number; current: number; completed: boolean } | null = null;

  constructor(private readonly controls: PlaybackControls) {
    this.player = new PcmPlayer((id) => {
      this.clearOutputTimer();
      controls.consumed(id);
    }, () => this.update());
  }

  get requestId(): string | null {
    return this.session?.id ?? null;
  }

  attachStatusBar(element: HTMLElement): void {
    this.panel = createSpeakerStatus(element, {
      playPause: () => void this.toggle(),
      next: () => this.skip(),
      stop: this.controls.stop,
      unload: this.controls.unload,
      speed: () => this.controls.change({ playbackRate: nextPreset(PLAYBACK_RATE_PRESETS, this.player.playbackRate) }),
      volume: () => this.controls.change({ volume: nextPreset(VOLUME_PRESETS, this.player.outputVolume) })
    });
    this.update();
  }

  setModelState(state: ModelState): void {
    this.panel?.setModelState(state);
  }

  configure({ dictorEnabled, showSpeakerStatus, playbackRate, volume }: TtsSettings, ui: UiText): void {
    this.player.setRate(playbackRate);
    this.player.setVolume(volume);
    this.panel?.configure(dictorEnabled && showSpeakerStatus, this.player.playbackRate, this.player.outputVolume, ui);
    this.update();
  }

  async startSession(id: string): Promise<void> {
    this.session = { id, total: 0, current: 0, completed: false };
    this.player.beginStream(3);
    this.update();
    try {
      await this.player.activate();
    } catch {
      if (this.requestId === id) this.player.dispose();
      throw new UiError("audioStartFailed");
    }
  }

  started(id: string, total: number): void {
    if (this.session?.id !== id) return;
    this.session.total = total;
    this.update();
  }

  ready(id: string, windowPackets: number): void {
    if (id === this.requestId) this.player.beginStream(windowPackets);
  }

  enqueueAudio(packet: AudioQueueItem): void {
    if (packet.requestId === this.requestId) this.player.enqueue(packet);
  }

  completed(id: string): void {
    if (this.session?.id !== id) return;
    this.session.completed = true;
    this.player.finishStream();
    this.update();
  }

  clearSession(): void {
    this.clearOutputTimer();
    this.session = null;
    this.player.clear();
    this.panel?.update("idle", 0, 0);
  }

  dispose(): void {
    this.clearOutputTimer();
    this.panel = undefined;
    this.player.dispose();
  }

  private async toggle(): Promise<void> {
    const session = this.session;
    if (!session) return this.controls.play();
    if (!this.player.isPaused) {
      if (this.player.sentenceIndex !== null) {
        this.controls.paused(session.id, true);
        this.player.pause();
      }
      return;
    }
    try {
      await this.player.activate();
      if (this.session === session) {
        this.controls.paused(session.id, false);
        this.player.resume();
      }
    } catch {
      if (this.session === session) {
        this.player.dispose();
        this.controls.error(new UiError("audioResumeFailed"));
      }
    }
  }

  private skip(): void {
    const index = this.player.sentenceIndex;
    if (!this.session || index === null || index + 1 >= this.session.total) return;
    this.controls.skip(this.session.id, index);
    this.player.skipThrough(index);
  }

  private clearOutputTimer(): void {
    clearTimeout(this.outputTimer);
    this.outputTimer = undefined;
  }

  private update(): void {
    const session = this.session;
    if (!session) return this.panel?.update("idle", 0, 0);
    const index = this.player.sentenceIndex;
    if (session.completed && index === null) return this.clearSession();
    if (index !== null) session.current = index + 1;
    if (!this.player.scheduled) this.clearOutputTimer();
    else if (!this.outputTimer) {
      this.outputTimer = setTimeout(() => {
        if (this.session !== session) return;
        this.player.dispose();
        this.controls.error(new UiError("audioResumeFailed", "Timeout: PCM"));
      }, 15_000);
    }
    const state: SpeakerState = this.player.isPaused ? "paused" : this.player.scheduled ? "speaking" : "loading";
    this.panel?.update(state, session.current, session.total, index !== null && session.current < session.total);
  }
}
