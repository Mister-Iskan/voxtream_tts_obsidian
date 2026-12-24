import { App, Notice, PluginSettingTab, setIcon, Setting } from "obsidian";
import { join } from "path";
import { installation, lease, runtimePaths } from "./device";
import { EnvironmentPanel } from "./environment-panel";
import { supported } from "./environment";
import { interfaceNames } from "./i18n";
import { isLanguageCode } from "./languages";
import type VoXtreamTtsPlugin from "./main";
import { Label, UiError } from "./messages";
import { isVoiceFileName, MODEL_IDLE_MINUTES, PLAYBACK_RATE, SPEAKING_RATE } from "./types";
import { ensureVoiceDirectory, observeVoiceFiles } from "./voice-files";
import { saveYoutubeVoice } from "./youtube-voice";

interface ClipEvent {
  time: Date;
  label: Label | Error;
  percent: number;
}

export class VoXtreamSettingsTab extends PluginSettingTab {
  private stopWatchingVoices: (() => void) | null = null;
  private readonly youtubeClip = { name: "", url: "", start: "", end: "" };
  private progress?: ClipEvent;
  private readonly logs: ClipEvent[] = [];
  private developerOpen = false;
  private renderYoutube?: () => void;
  private renderLogs?: () => void;
  private readonly environment = new EnvironmentPanel(this.plugin, () => Boolean(this.youtubeSave));
  private youtubeSave: AbortController | null = null;

  constructor(app: App, private readonly plugin: VoXtreamTtsPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.closeVoiceObserver();
    const { containerEl, plugin } = this;
    const { ui } = plugin;
    const { strings } = ui;
    containerEl.empty();
    containerEl.lang = ui.locale;
    containerEl.dir = ui.direction;
    containerEl.addClass("voxtream3-tts-settings");
    const directory = plugin.deviceDirectory;
    const voices = directory ? join(directory, "voices") : null;

    this.languageSetting("uiLanguage", strings.uiLanguage, interfaceNames, "Obsidian");
    this.environment.attach(containerEl);

    this.heading(strings.narrator, ui.format({ key: "idleTimeout", value: MODEL_IDLE_MINUTES }));
    this.toggle("dictorEnabled", strings.enableNarrator,
      strings.narratorHint);
    const languages = ui.speechNames();
    const systemName = languages.find(({ code }) => code === plugin.systemLanguage)?.name;
    this.languageSetting("language", strings.textLanguage, languages, systemName ?? plugin.systemLanguage);
    const voice = new Setting(containerEl).setName(strings.voice)
      .setDesc(strings.voiceHint)
      .addDropdown((dropdown) => dropdown.addOptions({ male: strings.male, female: strings.female, custom: strings.custom })
        .setValue(plugin.settings.voice).onChange((value) => {
          const saved = plugin.updateSettings({ voice: value === "female" || value === "custom" ? value : "male" });
          this.display();
          return saved;
        }));
    if (plugin.settings.voice === "custom") this.addCustomVoiceSettings(voice, voices);
    this.slider("speakingRate", strings.speechRate, SPEAKING_RATE,
      strings.speechRateHint);

    this.addYoutubeSettings(voices);
    this.heading(strings.text);
    this.toggle("cleanup", strings.cleanup, strings.cleanupHint);

    this.heading(strings.playback);
    this.slider("playbackRate", strings.speed, PLAYBACK_RATE);
    this.slider("volume", strings.volume, { min: 0, max: 100, step: 1 });
    this.toggle("showSpeakerStatus", strings.showPanel);

    this.addDeveloperSettings();
  }

  private languageSetting(key: "uiLanguage" | "language", title: string,
    options: typeof interfaceNames, automatic: string): void {
    const { plugin } = this;
    const row = new Setting(this.containerEl);
    row.nameEl.addClass("voxtream3-tts-language");
    const icon = row.nameEl.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(icon, "languages");
    row.nameEl.append(title);
    row.addDropdown((dropdown) => {
      dropdown.selectEl.setAttr("aria-label", title);
      dropdown.addOption("auto", `${plugin.ui.strings.automatic} (${automatic})`);
      for (const { code, name } of options) dropdown.addOption(code, name);
      dropdown.setValue(plugin.settings[key]).onChange((value) => {
        if (value !== "auto" && !isLanguageCode(value)) return;
        const saved = plugin.updateSettings({ [key]: value });
        if (key === "uiLanguage") this.display();
        return saved;
      });
    });
  }

  hide(): void {
    this.closeVoiceObserver();
    this.environment.detach();
    this.renderYoutube = undefined;
    this.renderLogs = undefined;
    super.hide();
  }

  dispose(): void {
    this.environment.dispose();
    this.youtubeSave?.abort();
    this.hide();
  }

  offerSetup(): void {
    const root = this.plugin.deviceDirectory;
    if (!root || this.plugin.settings.pythonCommand || this.plugin.maintaining) return;
    try {
      if (!supported || installation(root)) return;
      const key = "voxtream3-tts:setup-offered";
      if (this.plugin.app.loadLocalStorage?.(key)) return;
      this.plugin.app.saveLocalStorage?.(key, "1");
      this.environment.offer("install");
    } catch {
      return;
    }
  }

  private addYoutubeSettings(voices: string | null): void {
    const { strings } = this.plugin.ui;
    this.heading(strings.youtubeVoice, strings.clipHint);
    const fields = [
      ["url", strings.youtubeLink, "https://youtu.be/…"],
      ["start", strings.start, "01:05"],
      ["end", strings.end, "01:17.500"],
      ["name", strings.voiceName, strings.example]
    ] as const;
    for (const [key, name, placeholder] of fields) {
      const setting = new Setting(this.containerEl).setName(name);
      if (key === "name") setting.setDesc(strings.nameHint);
      setting.addText((field) => field.setPlaceholder(placeholder).setValue(this.youtubeClip[key])
        .onChange((value) => { this.youtubeClip[key] = value; }));
    }
    const save = new Setting(this.containerEl).setName(strings.clip);
    save.controlEl.addClass("voxtream3-tts-save");
    const bar = save.controlEl.createEl("progress", {
      cls: "voxtream3-tts-download", attr: { max: "100", "aria-label": strings.saving }
    });
    save.addButton((button) => {
      button.setDisabled(!voices);
      if (voices) button.onClick(() => {
        if (this.youtubeSave) {
          this.youtubeSave.abort();
          button.setDisabled(true);
        } else {
          void this.saveYoutubeClip(voices);
        }
      });
      this.renderYoutube = () => {
        const busy = Boolean(this.youtubeSave);
        const percent = this.progress?.percent ?? 0;
        save.setDesc(this.progress ? this.eventText(this.progress) : "");
        bar.value = percent;
        bar.toggle(busy || percent === 100);
        button.setButtonText(busy ? strings.cancel : strings.saveMP3);
        button.setDisabled(!voices || Boolean(this.youtubeSave?.signal.aborted));
        if (busy) button.removeCta();
        else button.setCta();
      };
      this.renderYoutube();
    });
  }

  private addDeveloperSettings(): void {
    const { strings, locale } = this.plugin.ui;
    const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const section = this.containerEl.createEl("details", { cls: "voxtream3-tts-developer" });
    section.open = this.developerOpen;
    section.ontoggle = () => {
      this.developerOpen = section.open;
      if (section.open) this.renderLogs?.();
    };
    section.createEl("summary", { text: strings.developer });
    const row = new Setting(section).setName(strings.log)
      .setDesc(strings.logHint);
    const log = section.createEl("pre", {
      cls: "voxtream3-tts-log", attr: { role: "log", tabindex: "0", "aria-label": strings.log }
    });
    this.renderLogs = () => {
      log.setText(this.logs.map((event) => `${clock.format(event.time)}  ${this.eventText(event)}`).join("\n") || strings.noEvents);
      log.scrollTop = log.scrollHeight;
    };
    row.addButton((button) => button.setButtonText(strings.clearLog).onClick(() => {
      this.logs.length = 0;
      this.renderLogs?.();
    }));
    this.renderLogs();
  }

  private eventText({ label }: ClipEvent): string {
    const { ui } = this.plugin;
    if (label instanceof Error) return ui.format({ key: "error", value: ui.format(label) });
    return ui.format(label);
  }

  private updateProgress(label: Label | Error, percent: number): void {
    this.progress = { time: new Date(), label, percent };
    this.logs.push(this.progress);
    if (this.logs.length > 50) this.logs.shift();
    this.renderYoutube?.();
    this.renderLogs?.();
  }

  private async saveYoutubeClip(voices: string): Promise<void> {
    const root = this.plugin.deviceDirectory;
    if (!root || this.plugin.maintaining) {
      new Notice(this.plugin.ui.strings.waitForEnvironment);
      return;
    }
    const operation = new AbortController();
    let release: (() => void) | undefined;
    this.youtubeSave = operation;
    this.updateProgress("checkingClip", 1);
    try {
      const installed = installation(root);
      if (!installed && !this.plugin.settings.pythonCommand) throw new UiError("installFirst");
      const cutter = installed ? runtimePaths(installed.directory).cutter : undefined;
      if (installed) release = lease(root);
      const file = await saveYoutubeVoice(voices, this.youtubeClip, operation.signal, cutter, (label, percent) => {
        this.updateProgress(label, Math.max(this.progress?.percent ?? 0, percent));
      });
      this.updateProgress("clipSaved", 100);
      new Notice(this.plugin.ui.format({ key: "savedFile", value: file }));
    } catch (error) {
      if (operation.signal.aborted) {
        this.updateProgress("saveCancelled", 0);
        return;
      }
      const failure = error instanceof Error && !("code" in error) ? error : new UiError("writeFailed");
      this.updateProgress(failure, 0);
      new Notice(this.plugin.ui.format(failure));
    } finally {
      release?.();
      this.youtubeSave = null;
      this.renderYoutube?.();
    }
  }

  private closeVoiceObserver(): void {
    this.stopWatchingVoices?.();
    this.stopWatchingVoices = null;
  }

  private addCustomVoiceSettings(voiceSetting: Setting, directory: string | null): void {
    const { strings } = this.plugin.ui;
    const unavailable = strings.voiceFolderUnavailable;
    voiceSetting.addButton((button) => button.setButtonText(strings.addVoice).setDisabled(!directory)
      .onClick(async () => {
        if (!directory) return;
        try {
          await ensureVoiceDirectory(directory);
          const { shell }: { shell: { openPath: (path: string) => Promise<string> } } = require("electron");
          const error = await shell.openPath(directory);
          if (error) new Notice(this.plugin.ui.strings.openFolderFailed);
        } catch {
          new Notice(this.plugin.ui.strings.openFolderFailed);
        }
      }));

    new Setting(this.containerEl)
      .setName(strings.voiceFile)
      .setDesc(strings.voiceFileHint)
      .addDropdown((dropdown) => {
        dropdown.addOption("", directory ? strings.loading : unavailable).setDisabled(true);
        if (!directory) return;
        dropdown.onChange((voiceFile) => {
          if (isVoiceFileName(voiceFile)) return this.plugin.updateSettings({ voiceFile });
        });
        const observer = observeVoiceFiles(directory, (files) => {
          dropdown.selectEl.options.length = 0;
          dropdown.addOption("", files === null ? unavailable : files.length ? strings.chooseVoice : strings.noVoices);
          dropdown.selectEl.options[0].disabled = true;
          for (const name of files ?? []) dropdown.addOption(name, name);
          const selected = this.plugin.settings.voiceFile;
          dropdown.setValue(files?.includes(selected) ? selected : "").setDisabled(!files?.length);
        });
        const settingsWindow = this.containerEl.ownerDocument.defaultView;
        settingsWindow?.addEventListener("focus", observer.refresh);
        this.stopWatchingVoices = () => {
          observer.close();
          settingsWindow?.removeEventListener("focus", observer.refresh);
        };
      });
  }

  private heading(title: string, description?: string): void {
    this.containerEl.createEl("h3", { text: title });
    if (description) this.containerEl.createEl("p", { cls: "setting-item-description", text: description });
  }

  private toggle(key: "dictorEnabled" | "cleanup" | "showSpeakerStatus", name: string, description = ""): void {
    new Setting(this.containerEl).setName(name).setDesc(description)
      .addToggle((toggle) => toggle.setValue(this.plugin.settings[key])
        .onChange((value) => this.plugin.updateSettings({ [key]: value })));
  }

  private slider(key: "speakingRate" | "playbackRate" | "volume", name: string,
    limits: { min: number; max: number; step: number }, description = ""): void {
    const scale = key === "volume" ? 100 : 1;
    new Setting(this.containerEl).setName(name).setDesc(description)
      .addSlider((slider) => slider.setLimits(limits.min, limits.max, limits.step)
        .setDynamicTooltip().setValue(this.plugin.settings[key] * scale)
        .onChange((value) => this.plugin.updateSettings({ [key]: value / scale })));
  }
}
