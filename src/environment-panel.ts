import { readdirSync } from "fs";
import { Modal, Notice, requireApiVersion, Setting } from "obsidian";
import { join } from "path";
import { cachedBytes, installation } from "./device";
import { systemCode } from "./diagnostics";
import { manage, requiredGB, supported, Task } from "./environment";
import { showIssueReport } from "./issue-report";
import { STREAM_VERSION } from "./protocol";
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
  private failureReport?: string;
  private confirm = false;
  private modal?: Modal;
  private modalBody?: HTMLElement;
  private disposed = false;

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
    this.disposed = true;
    this.detach();
    this.operation?.abort();
    this.modal?.close();
  }

  private setupDescription(): string {
    const { ui } = this.plugin;
    const space = requiredGB.toLocaleString(ui.locale, { style: "unit", unit: "gigabyte" });
    const sources = "GitHub, PyPI, conda-forge, npm, Hugging Face";
    return [
      ui.strings.installHint,
      "uv · Python 3.13 · FFmpeg · Node.js · eSpeak NG · VoXtream3 · yt_cut",
      ui.format({ key: "downloadFrom", value: process.platform === "linux" ? sources + ", Debian, PyTorch" : sources }),
      ui.format({ key: "diskSize", value: space })
    ].join("\n");
  }

  offer(task: "install" | "repair"): void {
    if (this.disposed || this.operation || this.modal || !supported) return;
    const modal = new Modal(this.plugin.app);
    this.modal = modal;
    const { strings } = this.plugin.ui;
    modal.titleEl.setText("VoXtream3 · " + strings.environment);
    for (const text of this.setupDescription().split("\n")) modal.contentEl.createEl("p", { text });
    new Setting(modal.contentEl)
      .addButton((button) => button.setButtonText(strings.cancel).onClick(() => modal.close()))
      .addButton((button) => button.setButtonText(task === "install" ? strings.install : strings.repair).setCta().onClick(() => {
        this.modal = undefined;
        modal.close();
        void this.run(task);
      }));
    modal.onClose = () => { if (this.modal === modal) this.modal = undefined; };
    modal.open();
  }

  private showProgress(): void {
    if (this.disposed || this.modal) return;
    const modal = new Modal(this.plugin.app);
    this.modal = modal;
    modal.titleEl.setText(this.plugin.ui.strings.environment);
    this.modalBody = modal.contentEl.createDiv();
    modal.onClose = () => {
      if (this.modal === modal) {
        if ((this.progress?.percent ?? 0) < 96) this.operation?.abort();
        this.modal = undefined;
        this.modalBody = undefined;
      }
    };
    modal.open();
    this.renderProgress();
  }

  private renderProgress(): void {
    const body = this.modalBody;
    if (!body) return;
    body.empty();
    const { ui } = this.plugin;
    if (!this.operation) {
      if (this.result) body.createEl("p", { text: ui.format(this.result), attr: { role: "status" } });
      if (this.failureReport) showIssueReport(body, ui, this.failureReport);
      new Setting(body).addButton((button) => button.setButtonText("OK").onClick(() => this.modal?.close()));
      return;
    }
    body.createEl("p", { text: this.progress ? ui.format(this.progress.label) : ui.strings.stopping });
    const bar = body.createEl("progress", { attr: { max: "100" } });
    if (this.progress) {
      bar.value = this.progress.percent;
      body.createSpan({ text: " " + this.progress.percent + "%" });
    }
    if ((this.progress?.percent ?? 0) >= 96) return;
    new Setting(body).addButton((button) => button.setButtonText(ui.strings.cancel).onClick(() => {
      button.setDisabled(true);
      this.operation?.abort();
    }));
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
    let cached;
    try {
      installed = installation(root);
      cached = cachedBytes(root);
    } catch (error) {
      row.setDesc(error instanceof Error && !("code" in error) ? ui.format(error) : strings.checkFolder);
      if (this.failureReport) showIssueReport(container, ui, this.failureReport);
      return;
    }
    if (this.confirm && (installed || cached)) {
      row.setName(strings.confirmRemoval)
        .setDesc(ui.format({ key: "removalHint", value: size((installed?.bytes ?? 0) + cached) }))
        .addButton((button) => button.setButtonText(strings.cancel).onClick(() => {
          this.confirm = false;
          this.render();
        }))
        .addButton((button) => {
          if (requireApiVersion("1.13.0")) button.setDestructive().setCta();
          else button.setClass("mod-warning");
          button.setButtonText(strings.removeConfirm).onClick(() => this.run("remove"));
        });
      return;
    }
    if (installed) {
      const update = installed.streamVersion === STREAM_VERSION ? "" : " · " + strings.versionMismatch;
      row.setDesc(strings.installed + " · " + installed.version + " · " + size(installed.bytes) + " · " + strings.shared + update);
      if (supported) {
        row.addButton((button) => button.setButtonText(strings.verify).onClick(() => this.run("verify")))
          .addButton((button) => button.setButtonText(strings.repair).onClick(() => this.offer("repair")));
      }
    } else if (supported) {
      row.setDesc(this.setupDescription())
        .addButton((button) => button.setButtonText(strings.install).setCta().onClick(() => this.offer("install")));
    } else {
      row.setDesc(strings.unsupported);
    }
    if (installed || cached) {
      row.addButton((button) => button.setButtonText(strings.remove).onClick(() => {
        this.confirm = true;
        this.render();
      }));
    }
    if (this.result) container.createEl("p", { cls: "setting-item-description", text: ui.format(this.result), attr: { role: "status" } });
    if (this.failureReport) showIssueReport(container, ui, this.failureReport);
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
    if (this.disposed || this.operation || !root) return;
    if (this.savingVoice()) {
      new Notice(this.plugin.ui.strings.waitForClip);
      return;
    }
    this.confirm = false;
    this.plugin.maintaining = true;
    this.task = task;
    const operation = this.operation = new AbortController();
    this.progress = undefined;
    this.failureReport = undefined;
    try {
      if (task === "install" || task === "repair") this.showProgress();
      this.render();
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
          this.renderProgress();
        }, this.plugin.speechLanguage);
        if (task !== "verify") await this.plugin.updateSettings({ pythonCommand: "" });
        this.result = task === "remove" ? "removed"
          : task === "verify" ? "verified" : "ready";
      }
    } catch (error) {
      if (operation.signal.aborted) this.result = "cancelled";
      else {
        this.result = error instanceof UiError ? error : new UiError("checkPackage", systemCode(error));
        this.failureReport = this.plugin.recordFailure(task, error, this.progress);
      }
    } finally {
      this.plugin.maintaining = false;
      this.operation = undefined;
      this.render();
      this.renderProgress();
      if (!this.modalBody && !this.container && !this.disposed && this.result) new Notice(this.plugin.ui.format(this.result));
    }
  }
}
