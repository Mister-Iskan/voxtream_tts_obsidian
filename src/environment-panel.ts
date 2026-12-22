import { readdirSync } from "fs";
import { Notice, Setting } from "obsidian";
import { join } from "path";
import { installation } from "./device";
import { distribution, manage, Task } from "./environment";
import type VoXtreamTtsPlugin from "./main";
import { Label, UiError } from "./messages";
import { isVoiceFileName } from "./types";
import { migrateVoices } from "./voice-files";

export class EnvironmentPanel {
  private container?: HTMLElement;
  private operation?: AbortController;
  private task?: Task | "migrate";
  private progress?: { label: Label; percent: number };
  private result?: Label | Error;
  private confirm = false;

  constructor(private readonly plugin: VoXtreamTtsPlugin, private readonly savingVoice: () => boolean) {}

  attach(container: HTMLElement): void {
    this.container = container.createDiv({ cls: "voxtream3-tts-environment" });
    this.render();
  }

  detach(): void {
    this.container = undefined;
    this.confirm = false;
  }

  dispose(): void {
    this.detach();
    this.operation?.abort();
  }

  private render(): void {
    const container = this.container;
    const root = this.plugin.deviceDirectory;
    if (!container || !root) return;
    const { ui } = this.plugin;
    const { strings } = ui;
    const size = (bytes: number) => (bytes / 1e9).toLocaleString(ui.locale, {
      style: "unit", unit: "gigabyte", maximumFractionDigits: 2
    });
    container.empty();
    const row = new Setting(container).setName(strings.environment);
    if (this.operation) {
      row.setDesc(this.progress ? ui.format(this.progress.label) : strings.stopping);
      const bar = row.controlEl.createEl("progress", { attr: { max: "100", "aria-label": strings.environmentStatus } });
      if (this.progress) bar.value = this.progress.percent;
      if (this.progress && this.progress.percent < 96 && this.task !== "remove") {
        row.addButton((button) => button.setButtonText(strings.cancel).onClick(() => {
          button.setDisabled(true);
          this.operation?.abort();
        }));
      }
      return;
    }
    let installed;
    try {
      installed = installation(root);
    } catch (error) {
      row.setDesc(error instanceof Error && !("code" in error) ? ui.format(error) : strings.checkFolder);
      return;
    }
    if (this.confirm && installed) {
      row.setName(strings.confirmRemoval)
        .setDesc(ui.format({ key: "removalHint", value: size(installed.bytes) }))
        .addButton((button) => button.setButtonText(strings.cancel).onClick(() => {
          this.confirm = false;
          this.render();
        }))
        .addButton((button) => button.setButtonText(strings.removeConfirm).setWarning().onClick(() => this.run("remove")));
      return;
    }
    const source = distribution?.source;
    const download = distribution?.archives.reduce((total, part) => total + part.bytes, 0) ?? 0;
    const origin = source?.startsWith("https://") ? ui.format({ key: "downloadFrom", value: new URL(source).hostname }) + " · " + size(download)
      : strings.offline;
    if (installed) {
      const status = installed.checks === distribution?.checks ? strings.installed : strings.otherBuild;
      row.setDesc(status + " · " + installed.version + " · " + size(installed.bytes) + " · " + strings.shared);
      if (distribution) {
        row.addButton((button) => button.setButtonText(strings.verify).onClick(() => this.run("verify")))
          .addButton((button) => button.setButtonText(strings.repair).setTooltip(origin).onClick(() => this.run("repair")));
      }
      row.addButton((button) => button.setButtonText(strings.remove).onClick(() => {
        this.confirm = true;
        this.render();
      }));
    } else if (distribution) {
      row.setDesc(strings.installHint + " " + origin + " · " + ui.format({ key: "diskSize", value: size(distribution.bytes) }))
        .addButton((button) => button.setButtonText(strings.install).setCta().onClick(() => this.run("install")));
    } else {
      row.setDesc(strings.unsupported);
    }
    if (this.result) container.createEl("p", { cls: "setting-item-description", text: ui.format(this.result), attr: { role: "status" } });
    const pluginDirectory = this.plugin.getPluginDirectory();
    if (pluginDirectory && this.hasLegacyVoices(pluginDirectory)) {
      new Setting(container).setName(strings.oldVoices)
        .setDesc(strings.moveHint)
        .addButton((button) => button.setButtonText(strings.move).onClick(() => this.run("migrate")));
    }
    if (!installed && typeof this.plugin.app.saveLocalStorage === "function") {
      const advanced = container.createEl("details");
      advanced.createEl("summary", { text: strings.customPython });
      new Setting(advanced).setName(ui.format({ key: "pythonPath", value: "tts_core" }))
        .setDesc(strings.pythonHint)
        .addText((field) => field.setPlaceholder(process.platform === "win32" ? "C:\\…\\.venv\\Scripts\\python.exe" : "/…/.venv/bin/python")
          .setValue(this.plugin.settings.pythonCommand)
          .onChange((value) => this.plugin.updateSettings({ pythonCommand: value.trim() })));
    }
  }

  private hasLegacyVoices(plugin: string): boolean {
    try {
      return readdirSync(join(plugin, "voices"), { withFileTypes: true })
        .some((entry) => entry.isFile() && isVoiceFileName(entry.name));
    } catch {
      return false;
    }
  }

  private async run(task: Task | "migrate"): Promise<void> {
    const root = this.plugin.deviceDirectory;
    if (this.operation || !root) return;
    if (this.savingVoice()) {
      new Notice(this.plugin.ui.strings.waitForClip);
      return;
    }
    this.confirm = false;
    this.plugin.maintaining = true;
    this.task = task;
    const operation = this.operation = new AbortController();
    this.progress = undefined;
    this.render();
    try {
      await this.plugin.stopForMaintenance();
      operation.signal.throwIfAborted();
      if (task === "migrate") {
        const directory = this.plugin.getPluginDirectory();
        if (!directory) throw new UiError("pluginFolderUnavailable");
        const count = await migrateVoices(directory, root);
        this.result = { key: "moved", value: count };
      } else {
        await manage(root, task, operation.signal, (label, percent) => {
          this.progress = { label, percent };
          this.render();
        });
        if (task !== "verify") await this.plugin.updateSettings({ pythonCommand: "" });
        this.result = task === "remove" ? "removed"
          : task === "verify" ? "verified" : "ready";
      }
    } catch (error) {
      this.result = operation.signal.aborted ? "cancelled"
        : error instanceof Error && !("code" in error) ? error : "checkPackage";
    } finally {
      this.plugin.maintaining = false;
      this.operation = undefined;
      this.render();
    }
  }
}
