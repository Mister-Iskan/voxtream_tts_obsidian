import { shell } from "electron";
import { App, Notice, PluginSettingTab, requireApiVersion, setIcon, Setting } from "obsidian";
import { join } from "path";
import { installation, lease, runtimePaths } from "./device";
import { EnvironmentPanel } from "./environment-panel";
import { supported } from "./environment";
import { interfaceNames } from "./i18n";
import { showIssueReport } from "./issue-report";
import { isLanguageCode } from "./languages";
import type VoXtreamTtsPlugin from "./main";
import { Label, UiError } from "./messages";
import { IDLE_MINUTES, isVoiceFileName, PLAYBACK_RATE, SPEAKING_RATE } from "./types";
import { ensureVoiceDirectory, observeVoiceFiles } from "./voice-files";
import { saveYoutubeVoice } from "./youtube-voice";

interface ClipEvent {
  time: Date;
  label: Label | Error;
  percent: number;
}

interface SettingsRow {
  name: string;
  desc?: string;
  aliases?: string[];
  render: (row: Setting) => void | (() => void);
}

interface SettingsSection {
  type: "group";
  heading?: string;
  items: SettingsRow[];
}

export class VoXtreamSettingsTab extends PluginSettingTab {
  private stopWatchingVoices: (() => void) | null = null;
  private readonly youtubeClip = { name: "", url: "", start: "", end: "" };
  private progress?: ClipEvent;
  private readonly logs: ClipEvent[] = [];
  private developerOpen = false;
  private renderYoutube?: () => void;
  private renderLogs?: () => void;
  renderReport?: () => void;
  private readonly environment = new EnvironmentPanel(this.plugin, () => Boolean(this.youtubeSave));
  private youtubeSave: AbortController | null = null;

  constructor(app: App, private readonly plugin: VoXtreamTtsPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingsSection[] {
    const { plugin } = this;
    const { ui } = plugin;
    const { strings } = ui;
    const directory = plugin.deviceDirectory;
    const voices = directory ? join(directory, "voices") : null;
    const idleLabel = (value: number) => ui.format({ key: "idleTimeout", value });
    const minutes = new Intl.NumberFormat(ui.locale, { style: "unit", unit: "minute" });
    const narrator: SettingsRow[] = [
      this.toggle("dictorEnabled", strings.enableNarrator, strings.narratorHint),
      this.toggle("preload", strings.preload),
      { name: idleLabel(plugin.settings.idleMinutes), render: row => {
        row.addDropdown(dropdown => {
          for (const value of IDLE_MINUTES) dropdown.addOption(String(value), minutes.format(value));
          dropdown.setValue(String(plugin.settings.idleMinutes)).onChange(value => {
            const idleMinutes = Number(value);
            row.setName(idleLabel(idleMinutes));
            return plugin.updateSettings({ idleMinutes });
          });
        });
      } },
      { name: strings.textLanguage, render: row => this.languageSetting(row, "language", strings.textLanguage) },
      { name: strings.voice, desc: strings.voiceHint, render: row => this.voiceSetting(row, voices) }
    ];
    if (plugin.settings.voice === "custom") {
      narrator.push({ name: strings.voiceFile, desc: strings.voiceFileHint, render: row => {
        this.watchVoices(row, voices);
        return () => this.closeVoiceObserver();
      } });
    }
    narrator.push(this.slider("speakingRate", strings.speechRate, SPEAKING_RATE, strings.speechRateHint));
    return [
      { type: "group", items: [
        { name: strings.uiLanguage, render: row => this.languageSetting(row, "uiLanguage", strings.uiLanguage) },
        { name: strings.environment, aliases: [strings.install, strings.customPython], render: row => {
          this.environment.attach(this.block(row));
          return () => this.environment.detach();
        } }
      ] },
      { type: "group", heading: strings.narrator, items: narrator },
      { type: "group", heading: strings.youtubeVoice, items: this.youtubeSettings(voices) },
      { type: "group", heading: strings.text, items: [this.toggle("cleanup", strings.cleanup, strings.cleanupHint)] },
      { type: "group", heading: strings.playback, items: [
        this.slider("playbackRate", strings.speed, PLAYBACK_RATE),
        this.slider("volume", strings.volume, { min: 0, max: 100, step: 1 }),
        this.toggle("showSpeakerStatus", strings.showPanel)
      ] },
      { type: "group", items: [
        { name: strings.developer, aliases: [strings.log, strings.copyReport], render: row => {
          this.addDeveloperSettings(this.block(row));
          return () => {
            this.renderLogs = undefined;
            this.renderReport = undefined;
          };
        } }
      ] }
    ];
  }

  display(): void {
    this.closeVoiceObserver();
    this.containerEl.empty();
    for (const section of this.getSettingDefinitions()) {
      if (section.heading) new Setting(this.containerEl).setName(section.heading).setHeading();
      for (const item of section.items) {
        const row = new Setting(this.containerEl).setName(item.name);
        if (item.desc) row.setDesc(item.desc);
        item.render(row);
      }
    }
  }

  private refresh(): void {
    if (requireApiVersion("1.13.0")) this.update();
    else this.display();
  }

  private block(row: Setting): HTMLElement {
    row.settingEl.empty();
    row.setClass("voxtream3-tts-block");
    return row.settingEl;
  }

  private languageSetting(row: Setting, key: "uiLanguage" | "language", title: string): void {
    const { plugin } = this;
    this.containerEl.lang = plugin.ui.locale;
    this.containerEl.dir = plugin.ui.direction;
    this.containerEl.addClass("voxtream3-tts-settings");
    const options = key === "uiLanguage" ? interfaceNames : plugin.ui.speechNames();
    const automatic = key === "uiLanguage" ? "Obsidian"
      : options.find(({ code }) => code === plugin.systemLanguage)?.name ?? plugin.systemLanguage;
    row.nameEl.empty();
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
        if (key === "uiLanguage") this.refresh();
        return saved;
      });
    });
  }

  hide(): void {
    this.closeVoiceObserver();
    this.environment.detach();
    this.renderYoutube = undefined;
    this.renderLogs = undefined;
    this.renderReport = undefined;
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

  private youtubeSettings(voices: string | null): SettingsRow[] {
    const { strings } = this.plugin.ui;
    const fields = [
      ["url", strings.youtubeLink, "https://youtu.be/…", strings.clipHint],
      ["start", strings.start, "01:05"],
      ["end", strings.end, "01:17.500"],
      ["name", strings.voiceName, strings.example, strings.nameHint]
    ] as const;
    const rows = fields.map<SettingsRow>(([key, name, placeholder, desc]) => ({
      name, desc, render: row => {
        row.addText((field) => field.setPlaceholder(placeholder).setValue(this.youtubeClip[key])
          .onChange((value) => { this.youtubeClip[key] = value; }));
      }
    }));
    rows.push({ name: strings.clip, render: row => {
      this.saveButton(row, voices);
      return () => { this.renderYoutube = undefined; };
    } });
    return rows;
  }

  private saveButton(save: Setting, voices: string | null): void {
    const { strings } = this.plugin.ui;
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

  private addDeveloperSettings(container: HTMLElement): void {
    const { strings, locale } = this.plugin.ui;
    const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const section = container.createEl("details", { cls: "voxtream3-tts-developer" });
    section.open = this.developerOpen;
    section.ontoggle = () => {
      this.developerOpen = section.open;
      if (section.open) this.renderLogs?.();
    };
    section.createEl("summary", { text: strings.developer });
    const report = section.createDiv();
    this.renderReport = () => {
      report.empty();
      if (this.plugin.lastReport) showIssueReport(report, this.plugin.ui, this.plugin.lastReport);
    };
    this.renderReport();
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
      this.plugin.recordFailure("youtube", error, this.progress && !(this.progress.label instanceof Error)
        ? { label: this.progress.label, percent: this.progress.percent } : undefined);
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

  private voiceSetting(row: Setting, directory: string | null): void {
    const { strings } = this.plugin.ui;
    row.addDropdown((dropdown) => dropdown.addOptions({ male: strings.male, female: strings.female, custom: strings.custom })
      .setValue(this.plugin.settings.voice).onChange((value) => {
        const saved = this.plugin.updateSettings({ voice: value === "female" || value === "custom" ? value : "male" });
        this.refresh();
        return saved;
      }));
    if (this.plugin.settings.voice !== "custom") return;
    row.addButton((button) => button.setButtonText(strings.addVoice).setDisabled(!directory)
      .onClick(async () => {
        if (!directory) return;
        try {
          await ensureVoiceDirectory(directory);
          const error = await shell.openPath(directory);
          if (error) new Notice(this.plugin.ui.strings.openFolderFailed);
        } catch {
          new Notice(this.plugin.ui.strings.openFolderFailed);
        }
      }));
  }

  private watchVoices(row: Setting, directory: string | null): void {
    this.closeVoiceObserver();
    const { strings } = this.plugin.ui;
    const unavailable = strings.voiceFolderUnavailable;
    row.addDropdown((dropdown) => {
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

  private toggle(key: "dictorEnabled" | "preload" | "cleanup" | "showSpeakerStatus", name: string, desc?: string): SettingsRow {
    return { name, desc, render: row => {
      row.addToggle((toggle) => toggle.setValue(this.plugin.settings[key])
        .onChange((value) => this.plugin.updateSettings({ [key]: value })));
    } };
  }

  private slider(key: "speakingRate" | "playbackRate" | "volume", name: string,
    limits: { min: number; max: number; step: number }, desc?: string): SettingsRow {
    const scale = key === "volume" ? 100 : 1;
    return { name, desc, render: row => {
      row.addSlider((slider) => {
        const value = this.plugin.settings[key] * scale;
        const legacy = !requireApiVersion("1.13.0");
        slider.setLimits(limits.min, limits.max, limits.step).setValue(value);
        if (legacy) slider.sliderEl.title = slider.getValuePretty();
        slider.onChange((next) => {
          if (legacy) slider.sliderEl.title = slider.getValuePretty();
          return this.plugin.updateSettings({ [key]: next / scale });
        });
      });
    } };
  }
}
