import { Setting } from "obsidian";
import type { UiText } from "./i18n";

export function showIssueReport(container: HTMLElement, ui: UiText, report: string): void {
  const { strings } = ui;
  const row = new Setting(container);
  row.nameEl.createEl("a", {
    text: "GitHub Issues", href: "https://github.com/Mister-Iskan/voxtream_tts_obsidian/issues",
    attr: { target: "_blank", rel: "noopener noreferrer" }
  });
  const preview = container.createEl("textarea", {
    cls: "voxtream3-tts-report", attr: { readonly: "", rows: "5", dir: "ltr", "aria-label": strings.copyReport }
  });
  preview.value = report;
  row.addButton(button => button.setButtonText(strings.copyReport).onClick(async () => {
    try {
      await window.navigator.clipboard.writeText(report);
      button.setButtonText(strings.copied);
    } catch {
      preview.focus();
      preview.select();
      button.setButtonText(process.platform === "darwin" ? "⌘C" : "Ctrl+C");
    }
  }));
}
