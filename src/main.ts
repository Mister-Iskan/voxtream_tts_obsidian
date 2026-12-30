import { remote } from "electron";
import { apiVersion, App, FileSystemAdapter, getLanguage, MarkdownView, moment, Notice, Plugin } from "obsidian";
import { resolve } from "path";
import { checkRoot, deviceRoot, installation } from "./device";
import { issueReport, modelProblem, Operation, Stage } from "./diagnostics";
import { interfaceLanguage, systemSpeechLanguage, UiText } from "./i18n";
import { LanguageCode, LANGUAGES } from "./languages";
import { PlaybackController } from "./playback-controller";
import { VoXtreamSettingsTab } from "./settings-tab";
import { TtsBridge, TtsBridgeCanceledError } from "./tts-bridge";
import { DEFAULT_SETTINGS, isVoiceFileName, readSettings, TtsSettings } from "./types";

export function getSelectedText(app: App): string {
  const view = app.workspace.getActiveViewOfType(MarkdownView);
  return view?.editor.getSelection().trim() || window.getSelection?.()?.toString().trim() || "";
}

function obsidianLanguage(): string {
  return getLanguage?.() || moment?.locale() || "ru";
}

function preferredLanguages(): readonly string[] {
  const fallback = window.navigator.languages;
  try {
    const languages = remote?.app?.getPreferredSystemLanguages?.();
    return languages?.length ? languages : fallback;
  } catch {
    return fallback;
  }
}

export default class VoXtreamTtsPlugin extends Plugin {
  ui = new UiText("ru");
  systemLanguage: LanguageCode = "ru";
  private translateCommands?: () => void;
  settings: TtsSettings = { ...DEFAULT_SETTINGS };
  deviceDirectory?: string;
  maintaining = false;
  lastReport = "";
  private settingsTab?: VoXtreamSettingsTab;
  private requestSequence = 0;
  private warmupId: string | null = null;
  private readonly bridge = new TtsBridge((state) => this.playback.setModelState(state));
  private readonly play = () => void this.speakSelection();
  private readonly playback = new PlaybackController({
    play: this.play,
    stop: () => this.stop(),
    unload: () => this.shutdown(),
    consumed: (id) => this.bridge.consumed(id),
    paused: (id, paused) => this.bridge.setPaused(id, paused),
    skip: (id, index) => this.bridge.skip(id, index),
    change: (settings) => void this.updateSettings(settings),
    error: (message) => {
      this.stop();
      this.notifyFailure("playback", message);
    }
  });

  async onload(): Promise<void> {
    this.settings = readSettings(await this.loadData());
    this.bridge.setIdleMinutes(this.settings.idleMinutes);
    this.systemLanguage = systemSpeechLanguage(preferredLanguages(), obsidianLanguage());
    this.setInterfaceLanguage();
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error(this.ui.strings.localFolder);
    checkRoot(deviceRoot, adapter.getBasePath());
    this.deviceDirectory = deviceRoot;
    const python: unknown = this.app.loadLocalStorage?.("voxtream3-tts:python");
    this.settings.pythonCommand = typeof python === "string" ? python : "";
    const ribbon = this.addRibbonIcon("volume-2", "VoXtream3: " + this.ui.strings.speak, this.play);
    const speak = this.addCommand({ id: "speak-selected-text", name: this.ui.strings.speak, callback: this.play });
    const stop = this.addCommand({ id: "stop-speaking", name: this.ui.strings.stop, callback: () => this.stop() });
    this.translateCommands = () => {
      const prefix = this.manifest.name + ": ";
      ribbon.setAttr("aria-label", prefix + this.ui.strings.speak);
      speak.name = prefix + this.ui.strings.speak;
      stop.name = prefix + this.ui.strings.stop;
    };
    this.playback.attachStatusBar(this.addStatusBarItem());
    this.playback.configure(this.settings, this.ui);
    const tab = this.settingsTab = new VoXtreamSettingsTab(this.app, this);
    this.addSettingTab(tab);
    this.register(() => tab.dispose());
    this.app.workspace.onLayoutReady(() => {
      if (this.settingsTab !== tab) return;
      tab.offerSetup();
      this.preload();
    });
  }

  onunload(): void {
    this.settingsTab = undefined;
    this.shutdown();
    this.playback.dispose();
  }

  recordFailure(operation: Operation, error: unknown, stage?: Stage): string {
    this.lastReport = issueReport(apiVersion, operation, error, stage);
    this.settingsTab?.renderReport?.();
    return this.lastReport;
  }

  private notifyFailure(operation: "load" | "speak" | "playback", error: unknown): void {
    this.recordFailure(operation, error);
    const { strings } = this.ui;
    const repair = error instanceof Error && modelProblem(error.message) && !this.settings.pythonCommand;
    const message = repair ? strings.modelFailed + "\n" + strings.environment + " → " + strings.repair
      : error instanceof Error ? this.ui.format(error)
      : operation === "load" ? strings.modelFailed : strings.speechFailed;
    new Notice(message + "\nVoXtream3 TTS → " + strings.developer + " → " + strings.copyReport, 10000);
  }

  getPluginDirectory(): string | null {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter) || !this.manifest.dir) return null;
    return resolve(adapter.getBasePath(), this.manifest.dir);
  }

  private setInterfaceLanguage(): void {
    const language = interfaceLanguage(this.settings.uiLanguage, obsidianLanguage());
    this.ui = new UiText(language);
    this.translateCommands?.();
  }

  updateSettings(changes: Partial<TtsSettings>): Promise<void> {
    const wasEnabled = this.settings.dictorEnabled;
    Object.assign(this.settings, changes);
    if (changes.idleMinutes !== undefined) this.bridge.setIdleMinutes(changes.idleMinutes);
    if (changes.uiLanguage !== undefined) this.setInterfaceLanguage();
    if (wasEnabled && !this.settings.dictorEnabled) this.shutdown();
    if (!wasEnabled && this.settings.dictorEnabled) void this.warmDictor();
    else if (changes.preload === true) this.preload();
    this.playback.configure(this.settings, this.ui);
    const { pythonCommand, ...portable } = this.settings;
    if (changes.pythonCommand !== undefined) this.app.saveLocalStorage?.("voxtream3-tts:python", pythonCommand || null);
    return this.saveData(portable).catch(() => {
      new Notice(this.ui.strings.saveFailed);
    });
  }

  get speechLanguage(): LanguageCode {
    return this.settings.language === "auto" ? this.systemLanguage : this.settings.language;
  }

  private speechRequest(text?: string) {
    if (this.maintaining) {
      new Notice(this.ui.strings.waitForEnvironment);
      return null;
    }
    const pluginDirectory = this.getPluginDirectory();
    if (!pluginDirectory) {
      new Notice(this.ui.strings.localFolder);
      return null;
    }
    const { voice, voiceFile, pythonCommand, speakingRate, cleanup } = this.settings;
    const language = this.speechLanguage;
    if (voice === "custom" && !isVoiceFileName(voiceFile)) {
      new Notice(this.ui.strings.chooseMP3);
      return null;
    }
    return {
      id: `${Date.now()}-${++this.requestSequence}`, pluginDirectory, pythonCommand, deviceDirectory: this.deviceDirectory,
      language, speakingRate, voice: voice === "custom" ? voiceFile : voice,
      text: text ?? LANGUAGES[language].sample, cleanup: text !== undefined && cleanup
    };
  }

  private preload(): void {
    if (!this.settings.preload || !this.settings.dictorEnabled || this.maintaining ||
        this.playback.requestId || this.warmupId) return;
    try {
      if (this.settings.pythonCommand || (this.deviceDirectory && installation(this.deviceDirectory))) {
        void this.warmDictor(true);
      }
    } catch (error) {
      this.recordFailure("load", error);
    }
  }

  private async warmDictor(background = false): Promise<void> {
    const input = this.speechRequest();
    if (!input) return;
    this.warmupId = input.id;
    try {
      await this.bridge.speak(input, {
        onStarted: () => undefined,
        onAudio: (packet) => this.bridge.consumed(packet.requestId)
      });
      if (!background && this.warmupId === input.id && !this.playback.requestId) new Notice(this.ui.strings.speechReady);
    } catch (error) {
      if (this.warmupId !== input.id || this.playback.requestId || error instanceof TtsBridgeCanceledError) return;
      this.notifyFailure("load", error);
    } finally {
      if (this.warmupId === input.id) this.warmupId = null;
    }
  }

  private async speakSelection(): Promise<void> {
    if (!this.settings.dictorEnabled) return;
    const text = getSelectedText(this.app);
    if (!text || text.length > 24_000) {
      new Notice(text ? this.ui.strings.tooLong : this.ui.strings.selectText);
      return;
    }
    const input = this.speechRequest(text);
    if (!input) return;
    this.stop();
    const { id } = input;
    try {
      const activation = this.playback.startSession(id);
      const speech = Promise.resolve().then(() => {
        if (this.playback.requestId !== id) return;
        return this.bridge.speak(input, {
          onStarted: (total) => this.playback.started(id, total),
          onReady: (windowPackets) => this.playback.ready(id, windowPackets),
          onAudio: (packet) => this.playback.enqueueAudio(packet)
        });
      });
      await Promise.all([activation, speech]);
      this.playback.completed(id);
    } catch (error) {
      if (error instanceof TtsBridgeCanceledError || this.playback.requestId !== id) return;
      this.stop();
      this.notifyFailure("speak", error);
    }
  }

  private stop(): void {
    const id = this.playback.requestId;
    if (id) this.bridge.cancel(id);
    this.playback.clearSession();
  }

  private shutdown(): void {
    this.stop();
    this.warmupId = null;
    this.bridge.shutdown();
  }

  async stopForMaintenance(): Promise<void> {
    this.stop();
    this.warmupId = null;
    await this.bridge.shutdownAndWait();
  }
}
