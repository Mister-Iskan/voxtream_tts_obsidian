import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { fakeContext, packet } from "./audio-fixtures.mjs";

globalThis.window = globalThis;

const bundled = await build({
  loader: { ".py": "text" },
  stdin: {
    contents: `
      export { default as Plugin, getSelectedText } from "./main";
      export { VoXtreamSettingsTab } from "./settings-tab";
      export { TtsBridgeCanceledError } from "./tts-bridge";
      export { LANGUAGES } from "./languages";
      export { interfaceLanguage, interfaceNames, systemSpeechLanguage, UiText } from "./i18n";
      export { translations } from "./locales";
      export { UiError } from "./messages";
      export { showIssueReport } from "./issue-report";
      export { processFailure } from "./diagnostics";
      export { readSettings } from "./types";
      export { FileSystemAdapter, Notice } from "obsidian";
    `,
    resolveDir: resolve(import.meta.dirname, "../src")
  },
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{
    name: "obsidian-fixture",
    setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "electron-fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "electron-fixture" }, () => ({
        contents: 'exports.remote = { app: { getPreferredSystemLanguages: () => ["he-IL", "en-US"] } };'
      }));
      builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "fixture", namespace: "obsidian-fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "obsidian-fixture" }, () => ({
        contents: `
          export class Plugin {}
          export const apiVersion = "1.16.2";
          export function getLanguage() { return "ru"; }
          export function requireApiVersion() { return !globalThis.legacySettings; }
          export const moment = { locale: () => "en" };
          export class PluginSettingTab {}
          export class Modal {}
          export class Setting {
            constructor(container) { this.nameEl = container; container.rows.push(this); }
            addButton(setup) {
              const button = {
                setButtonText(text) { this.text = text; return this; },
                onClick(action) { this.click = action; return this; }
              };
              setup(button);
              this.button = button;
              return this;
            }
            setName(name) { this.name = name; return this; }
            setDesc(desc) { this.desc = desc; return this; }
            setHeading() { this.heading = true; return this; }
          }
          export class FileSystemAdapter { getBasePath() { return "/tmp/vault"; } }
          export class MarkdownView {}
          export class Notice {
            static messages = [];
            constructor(message) { Notice.messages.push(message); }
          }
          export function setIcon() {}
        `
      }));
    }
  }]
});
const source = Buffer.from(bundled.outputFiles[0].text).toString("base64");
const { Plugin, VoXtreamSettingsTab, FileSystemAdapter, LANGUAGES, Notice, TtsBridgeCanceledError, getSelectedText, readSettings,
  interfaceLanguage, interfaceNames, systemSpeechLanguage, UiText, UiError, translations, showIssueReport, processFailure }
  = await import(`data:text/javascript;base64,${source}`);

function workspace(markdown) {
  return { onLayoutReady() {}, getActiveViewOfType: () => markdown == null ? null : { editor: { getSelection: () => markdown } } };
}

function createPlugin() {
  const plugin = new Plugin();
  plugin.saveData = async () => {};
  plugin.app = { workspace: workspace("Выделенный текст"), vault: { adapter: new FileSystemAdapter() } };
  plugin.manifest = { dir: ".obsidian/plugins/voxtream-tts" };
  return plugin;
}

function fakeElement(buttons = [], spans = {}) {
  return {
    className: "",
    buttons, spans,
    empty() { buttons.length = 0; },
    toggle(show) { this.hidden = !show; },
    addClass() {}, setAttr(key, value) { this[key] = value; }, setText(text) { this.text = text; },
    createSpan({ cls } = {}) {
      const span = fakeElement(buttons, spans);
      if (cls) spans[cls] = span;
      return span;
    },
    createDiv: () => fakeElement(buttons, spans),
    createEl(tag) {
      const element = fakeElement(buttons);
      if (tag === "button") buttons.push(element);
      return element;
    }
  };
}

function holdActivation(context) {
  let release;
  const activation = new Promise((resolve) => { release = resolve; });
  context.resume = () => activation;
  return release;
}

test("all speech languages ship complete offline UI dictionaries with intact placeholders", () => {
  const codes = Object.keys(LANGUAGES).sort();
  assert.deepEqual(Object.keys(translations).sort(), codes);
  assert.deepEqual(interfaceNames.map(({ code }) => code).sort(), codes);
  assert.equal(new Set(interfaceNames.map(({ name }) => name)).size, codes.length);
  const english = translations.en;
  for (const code of codes) {
    const ui = new UiText(code);
    assert.deepEqual(Object.keys(ui.strings).sort(), Object.keys(english).sort(), code);
    assert.deepEqual(ui.speechNames().map(({ code }) => code).sort(), codes);
    assert.notEqual(ui.strings.warm, ui.strings.cold, code);
    assert.notEqual(ui.strings.uiLanguage, ui.strings.textLanguage, code);
    assert.match(ui.strings.unloadHint, /▶/, code);
    assert.match(ui.strings.ready, /▶/, code);
    for (const [key, value] of Object.entries(ui.strings)) {
      assert.ok(value.trim(), code + ":" + key);
      assert.deepEqual(value.match(/{value}/g), english[key].match(/{value}/g), code + ":" + key);
      assert.doesNotMatch(value, /999|undefined|[\x00-\x1f]/);
    }
    assert.ok(ui.format({ key: "savedFile", value: "$&.mp3" }).includes("$&.mp3"));
    assert.equal(ui.format(new UiError("invalidDuration")), ui.strings.invalidDuration);
    assert.equal(ui.format(new Error("FFmpeg")), "FFmpeg");
  }
});

test("the model loading notice points to the last safe report and cancellation preserves it", async () => {
  const plugin = createPlugin();
  plugin.bridge.speak = async () => {
    throw new Error("VoXtream3 weights are missing. /private/Example/Secret.mp3?token=hidden");
  };
  await plugin.warmDictor();
  assert.match(Notice.messages.at(-1), /Разработчикам → Скопировать отчёт об ошибке/);
  assert.ok(Notice.messages.at(-1).includes(plugin.ui.strings.repair));
  assert.doesNotMatch(Notice.messages.at(-1), /Example|Secret|token|hidden/);
  const report = plugin.lastReport;
  assert.match(report, /Obsidian 1\.16\.2/);
  assert.match(report, /Operation: load/);
  assert.match(report, /Missing model weights/);
  assert.doesNotMatch(report, /Example|Secret|token|hidden|Выделенный текст/);
  plugin.bridge.speak = async () => { throw new TtsBridgeCanceledError(); };
  await plugin.warmDictor();
  assert.equal(plugin.lastReport, report);
});

test("Russian model failures identify the tagger without exposing the Windows profile", () => {
  const failure = processFailure({ key: "error", value: "VoXtream3 · ru" }, [
    'File "C:\\Users\\Профиль\\voxtream_backend.py", line 76',
    'File "C:\\Users\\Профиль\\rupostagger.py", line 63',
    "ValueError: Error opening model file 'C:\\Users\\Профиль\\rupostagger.model'"
  ].join("\n"), 1);
  assert.match(failure.detail, /RUAccent.*ValueError.*rupostagger\.py:63/);
  assert.doesNotMatch(failure.detail, /Users|Профиль|rupostagger\.model/);
});

test("a failed installation shows the exact report before copying; denied access selects it instead", async context => {
  const plugin = createPlugin();
  const tab = new VoXtreamSettingsTab(plugin.app, plugin);
  const fields = {};
  const body = {
    rows: [], empty() { this.rows.length = 0; },
    createEl(tag, props) {
      return fields[tag] = { props, focus() {}, select() { this.selected = true; } };
    }
  };
  const failure = processFailure({ key: "error", value: "VoXtream3 · ru" },
    'File "C:\\private\\Example\\backend.py", line 137\nOSError: [WinError -1073741795] Windows Error 0xc000001d', 1);
  plugin.deviceDirectory = "/not-used";
  tab.environment.showProgress = () => { tab.environment.modalBody = body; };
  plugin.stopForMaintenance = async () => {
    tab.environment.progress = { label: "warming", percent: 88 };
    throw failure;
  };
  const copied = [];
  const clipboard = { writeText: async text => { copied.push(text); } };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  context.after(() => { delete navigator.clipboard; });
  await tab.environment.run("install");
  const report = fields.textarea.value;
  assert.equal(report, plugin.lastReport);
  assert.match(report, /88%.*Loading model/);
  assert.match(report, /VoXtream3 · ru.*exit 1.*0xc000001d.*backend\.py:137/);
  assert.doesNotMatch(report, /private|Example/);
  assert.equal(fields.a.props.href, "https://github.com/Mister-Iskan/voxtream_tts_obsidian/issues");
  assert.deepEqual(copied, []);
  await body.rows[0].button.click();
  assert.deepEqual(copied, [report]);
  assert.equal(body.rows[0].button.text, plugin.ui.strings.copied);
  clipboard.writeText = async () => { throw new Error("Denied"); };
  body.empty();
  showIssueReport(body, plugin.ui, report);
  await body.rows[0].button.click();
  assert.equal(fields.textarea.selected, true);
  assert.equal(fields.textarea.value, report);
  plugin.stopForMaintenance = async () => {
    tab.environment.operation.abort();
    throw failure;
  };
  await tab.environment.run("install");
  assert.equal(tab.environment.failureReport, undefined);
  assert.equal(plugin.lastReport, report);
});

test("settings search reflects the selected voice and language without opening the tab", async () => {
  const plugin = createPlugin();
  const tab = new VoXtreamSettingsTab(plugin.app, plugin);
  const names = () => tab.getSettingDefinitions().flatMap(section => section.items.map(item => item.name));
  const { strings } = plugin.ui;
  assert.ok(names().includes(strings.environment));
  assert.ok(names().includes(strings.youtubeLink));
  assert.ok(!names().includes(strings.voiceFile));
  const voice = tab.getSettingDefinitions().flatMap(section => section.items).find(item => item.name === strings.voice);
  let updates = 0;
  tab.update = () => { updates++; };
  const dropdown = {
    addOptions() { return this; },
    setValue(value) { assert.equal(value, "male"); return this; },
    onChange(change) { this.change = change; }
  };
  voice.render({ addDropdown: setup => setup(dropdown) });
  await dropdown.change("custom");
  assert.equal(updates, 1);
  assert.ok(names().includes(strings.voiceFile));
  await plugin.updateSettings({ uiLanguage: "en" });
  assert.ok(names().includes(translations.en.volume));
});

test("pre-1.13 settings use native headings and preserve volume scaling", async (context) => {
  globalThis.legacySettings = true;
  context.after(() => { delete globalThis.legacySettings; });
  const plugin = createPlugin();
  const tab = new VoXtreamSettingsTab(plugin.app, plugin);
  const sections = tab.getSettingDefinitions();
  const volume = sections.flatMap(section => section.items).find(item => item.name === plugin.ui.strings.volume);
  const slider = {
    sliderEl: {},
    setLimits() { return this; },
    setValue(value) { this.value = value; return this; },
    getValuePretty() { return String(this.value); },
    onChange(change) { this.change = change; }
  };
  volume.render({ addSlider: setup => setup(slider) });
  assert.equal(slider.value, 100);
  await slider.change(25);
  assert.equal(plugin.settings.volume, 0.25);
  const rendered = [];
  tab.containerEl = { rows: [], empty() { this.rows.length = 0; } };
  for (const section of sections) {
    for (const item of section.items) item.render = row => rendered.push(row.name);
  }
  tab.getSettingDefinitions = () => sections;
  tab.refresh();
  assert.deepEqual(rendered, sections.flatMap(section => section.items.map(item => item.name)));
  assert.deepEqual(tab.containerEl.rows.filter(row => row.heading).map(row => row.name),
    sections.map(section => section.heading).filter(Boolean));
});

test("narrator idle duration persists, with a five-minute default for old or invalid settings", async () => {
  const plugin = createPlugin();
  const tab = new VoXtreamSettingsTab(plugin.app, plugin);
  for (const idleMinutes of [undefined, 0, -1, 1e9, "15"]) assert.equal(readSettings({ idleMinutes }).idleMinutes, 5);
  const idle = tab.getSettingDefinitions().flatMap(section => section.items).find(item => item.name.includes("5 минут"));
  const options = [];
  const dropdown = {
    addOption(key) { options.push(key); },
    setValue(value) { assert.equal(value, "5"); return this; },
    onChange(change) { this.change = change; }
  };
  idle.render({ addDropdown: setup => setup(dropdown), setName: name => assert.match(name, /30 минут/) });
  assert.deepEqual(options, ["5", "10", "15", "30", "60"]);
  let saved;
  plugin.saveData = async data => { saved = data; };
  await dropdown.change("30");
  assert.equal(readSettings(saved).idleMinutes, 30);
  assert.equal(plugin.bridge.idleMinutes, 30);
});

test("UI language follows Obsidian unless overridden, never the speech language", () => {
  assert.equal(readSettings({ language: "ja" }).uiLanguage, "auto");
  assert.equal(readSettings({ uiLanguage: "toString" }).uiLanguage, "auto");
  assert.equal(readSettings({ uiLanguage: "ar" }).uiLanguage, "ar");
  for (const [locale, code] of Object.entries({
    "pt-BR": "pt", "zh_CN": "cmn", "zh-yue": "yue", "yue-HK": "yue", no: "nb", "ru-RU": "ru", xx: "en"
  })) {
    assert.equal(interfaceLanguage("auto", locale), code);
    assert.equal(interfaceLanguage("ja", locale), "ja");
  }
});

test("automatic speech resolves system preferences before falling back to Obsidian", () => {
  for (const [locale, code] of Object.entries({
    "he-IL": "he", "iw_IL": "he", "ar-SA": "ar", "th-TH": "th", "ja-JP": "ja", "zh-Hans-CN": "cmn",
    "zh_Hant_HK": "yue", "yue-HK": "yue", "zh-TW": "cmn", "mn-MN": "mn", "mt-MT": "mt", "no-NO": "nb"
  })) {
    assert.equal(systemSpeechLanguage(["xx", locale, "en"], "ru"), code);
  }
  assert.equal(systemSpeechLanguage([], "uk-UA"), "uk");
  assert.equal(systemSpeechLanguage(["constructor"], "zz"), "en");
});

test("automatic speech uses the OS language for both loading and reading, without persisting it", async () => {
  const plugin = createPlugin();
  plugin.loadData = async () => null;
  plugin.addRibbonIcon = fakeElement;
  plugin.addCommand = (command) => command;
  plugin.addStatusBarItem = fakeElement;
  plugin.register = plugin.addSettingTab = () => {};
  const requests = [];
  plugin.bridge.speak = async (input) => { requests.push(input); };
  let saved;
  plugin.saveData = async (settings) => { saved = settings; };
  await plugin.onload();
  assert.equal(plugin.ui.language, "ru");
  assert.equal(plugin.systemLanguage, "he");
  assert.equal(requests.length, 0);
  assert.equal(plugin.speechRequest("שלום").language, "he");
  await plugin.updateSettings({ dictorEnabled: false });
  await plugin.updateSettings({ dictorEnabled: true });
  assert.equal(requests[0].language, "he");
  assert.equal(requests[0].text, LANGUAGES.he.sample);
  assert.equal(saved.language, "auto");
  await plugin.updateSettings({ language: "th" });
  await plugin.updateSettings({ uiLanguage: "ja" });
  assert.equal(plugin.speechRequest("สวัสดี").language, "th");
  assert.equal(readSettings(saved).language, "th");
  await plugin.updateSettings({ language: "auto" });
  assert.equal(plugin.speechRequest().language, "he");
  plugin.onunload();
});

test("switching UI language relabels the loaded model and controls in place", async () => {
  const plugin = createPlugin();
  const status = fakeElement();
  plugin.playback.attachStatusBar(status);
  plugin.playback.setModelState("warm");
  const [play, next] = status.buttons;
  const model = status.spans["voxtream3-tts-indicator__model"];
  const label = status.spans["voxtream3-tts-indicator__label"];
  let saved;
  plugin.saveData = async (data) => { saved = data; };
  plugin.bridge.speak = () => assert.fail("UI language must not load a model");
  for (const code of Object.keys(LANGUAGES)) {
    await plugin.updateSettings({ uiLanguage: code });
    assert.equal(model.text, translations[code].warm);
    assert.equal(label.text, translations[code].idle);
    assert.equal(play["aria-label"], translations[code].speak);
    assert.equal(next.title, translations[code].next);
    assert.equal(status.dir, ["ar", "fa", "he", "sd", "ug", "ur"].includes(code) ? "rtl" : "ltr");
    assert.equal(saved.uiLanguage, code);
    assert.equal(saved.language, "auto");
    assert.equal(status.buttons[0], play);
  }
  await plugin.updateSettings({ uiLanguage: "auto" });
  assert.equal(model.text, "Модель загружена");
});

test("warmup uses the saved language and its native phrase", async () => {
  assert.equal(Object.keys(LANGUAGES).length, 80);
  assert.equal(readSettings({ language: "constructor" }).language, "auto");
  const plugin = createPlugin();
  const calls = [];
  plugin.bridge.speak = async (input) => { calls.push(input); };
  for (const language of ["de", "ja", "cmn"]) {
    plugin.settings = readSettings({ language, dictorEnabled: false });
    plugin.updateSettings({ dictorEnabled: true });
    await Promise.resolve();
  }
  assert.deepEqual(calls.map(({ language, text }) => [language, text]), [
    ["de", "Guten Tag."], ["ja", "こんにちは。"], ["cmn", "大家好。"]
  ]);
});

test("manual enable warms the selected language and voice without starting playback", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  plugin.playback.player.createContext = () => context;
  Object.assign(plugin.settings, { language: "en", voice: "custom", voiceFile: "sample.mp3" });
  const inputs = [];
  const consumed = [];
  plugin.bridge.speak = async (input, handlers) => {
    inputs.push(input);
    handlers.onStarted(1);
    handlers.onAudio(packet(0, 0.24, input.id));
  };
  plugin.bridge.consumed = (id) => consumed.push(id);
  Notice.messages.length = 0;

  plugin.loadData = async () => ({ ...plugin.settings });
  plugin.addRibbonIcon = plugin.addCommand = plugin.addSettingTab = plugin.register = () => undefined;
  plugin.addStatusBarItem = fakeElement;
  await plugin.onload();
  plugin.updateSettings({ dictorEnabled: true });
  assert.equal(inputs.length, 0);
  plugin.updateSettings({ dictorEnabled: false });
  plugin.updateSettings({ dictorEnabled: true });
  plugin.updateSettings({ dictorEnabled: true });
  await Promise.resolve();

  assert.deepEqual(inputs.map(({ text, language, voice, cleanup }) => [text, language, voice, cleanup]),
    [["The voice is ready.", "en", "sample.mp3", false]]);
  assert.deepEqual(consumed, [inputs[0].id]);
  assert.equal(plugin.playback.requestId, null);
  assert.equal(context.nodes.length, 0);
  assert.deepEqual(Notice.messages, ["VoXtream3 готов к озвучке."]);
});

test("Play takes over during warmup; Stop before audio activation leaves warmup alone", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  const activate = holdActivation(context);
  plugin.playback.player.createContext = () => context;
  const inputs = [];
  const cancellations = [];
  let cancelWarmup;
  plugin.bridge.cancel = (id) => cancellations.push(id);
  plugin.bridge.speak = async (input) => {
    inputs.push(input);
    if (inputs.length === 1) {
      await new Promise((resolve, reject) => { cancelWarmup = reject; });
    } else {
      cancelWarmup(new TtsBridgeCanceledError());
    }
  };
  Notice.messages.length = 0;
  plugin.updateSettings({ dictorEnabled: false });
  plugin.updateSettings({ dictorEnabled: true });

  const stopped = plugin.speakSelection();
  const stoppedId = plugin.playback.requestId;
  plugin.stop();
  const pending = plugin.speakSelection();
  activate();
  await Promise.all([stopped, pending]);

  assert.deepEqual(cancellations, [stoppedId]);
  assert.deepEqual(inputs.map((input) => input.text), ["Голос готов.", "Выделенный текст"]);
  assert.notEqual(stoppedId, inputs[1].id);
  assert.deepEqual(Notice.messages, []);
});

test("turning off the dictor and unloading the plugin ignore late warmup callbacks", async () => {
  const plugin = createPlugin();
  let resolveWarmup;
  let shutdowns = 0;
  plugin.bridge.speak = () => new Promise((resolve) => { resolveWarmup = resolve; });
  plugin.bridge.shutdown = () => shutdowns++;
  Notice.messages.length = 0;

  plugin.updateSettings({ dictorEnabled: false });
  plugin.updateSettings({ dictorEnabled: true });
  const resolveOldWarmup = resolveWarmup;
  plugin.updateSettings({ dictorEnabled: false });
  resolveOldWarmup();
  await Promise.resolve();
  plugin.updateSettings({ dictorEnabled: true });
  plugin.onunload();
  resolveWarmup();
  await Promise.resolve();

  assert.equal(shutdowns, 3);
  assert.deepEqual(Notice.messages, []);
});

test("uses one snapshot of synthesis settings even when playback activation is delayed", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  const activate = holdActivation(context);
  plugin.playback.player.createContext = () => context;
  plugin.settings.voice = "female";
  const inputs = [];
  plugin.bridge.speak = async (input) => { inputs.push(input); };

  const pending = plugin.speakSelection();
  Object.assign(plugin.settings, { voice: "male", language: "en", speakingRate: 6, cleanup: false });
  activate();
  await pending;
  await plugin.speakSelection();
  assert.deepEqual(inputs.map(({ voice, language, speakingRate, cleanup }) => [voice, language, speakingRate, cleanup]),
    [["female", "ru", 4, true], ["male", "en", 6, false]]);
});

test("Python starts without waiting for audio, and a stuck device is closed", async timer => {
  timer.mock.timers.enable({ apis: ["setTimeout"] });
  const plugin = createPlugin();
  const context = fakeContext();
  holdActivation(context);
  plugin.playback.player.createContext = () => context;
  let started = false;
  plugin.bridge.speak = async () => { started = true; };
  const pending = plugin.speakSelection();
  await Promise.resolve();
  assert.equal(started, true);
  timer.mock.timers.tick(10_000);
  await pending;
  assert.equal(context.state, "closed");
  assert.equal(plugin.playback.requestId, null);
  assert.match(plugin.lastReport, /Operation: speak/);
});

test("the output timeout stops a frozen audio clock even after synthesis completes", async timer => {
  timer.mock.timers.enable({ apis: ["setTimeout"] });
  const plugin = createPlugin();
  const context = fakeContext();
  plugin.playback.player.createContext = () => context;
  plugin.bridge.speak = async (input, handlers) => {
    handlers.onStarted(1);
    handlers.onReady(20);
    handlers.onAudio(packet(0, 0.1, input.id));
  };
  await plugin.speakSelection();
  assert.equal(context.nodes.length, 1);
  timer.mock.timers.tick(15_000);
  assert.equal(plugin.playback.requestId, null);
  assert.equal(context.state, "closed");
  assert.match(plugin.lastReport, /Timeout: PCM/);
});

test("background loading is opt-in and never replaces an active request", async () => {
  const plugin = createPlugin();
  let calls = 0;
  plugin.settings.pythonCommand = "local";
  plugin.bridge.speak = async () => { calls++; };
  plugin.preload();
  assert.equal(calls, 0);
  await plugin.updateSettings({ preload: true });
  assert.equal(calls, 1);
  plugin.playback.player.createContext = fakeContext;
  await plugin.playback.startSession("active");
  plugin.preload();
  assert.equal(calls, 1);
  plugin.onunload();
});

test("stopping while audio activates does not start the old request", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  const activate = holdActivation(context);
  plugin.playback.player.createContext = () => context;
  const inputs = [];
  plugin.bridge.speak = async (input) => {
    assert.equal(input.id, plugin.playback.requestId);
    inputs.push(input);
  };

  const first = plugin.speakSelection();
  plugin.stop();
  const next = plugin.speakSelection();
  const nextId = plugin.playback.requestId;
  activate();
  await Promise.all([first, next]);
  assert.deepEqual(inputs.map(({ id }) => id), [nextId]);
  assert.equal(plugin.playback.requestId, null);
});

test("late packets and completion cannot replace a newer playback session", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  plugin.playback.player.createContext = () => context;
  const requests = [];
  plugin.bridge.speak = (input, handlers) => new Promise((finish) => {
    requests.push({ ...handlers, id: input.id, finish });
  });
  const first = plugin.speakSelection();
  await new Promise(setImmediate);
  const second = plugin.speakSelection();
  await new Promise(setImmediate);
  const [old, current] = requests;
  current.onStarted(1);
  old.onStarted(4);
  old.onAudio(packet(0, 0.24, old.id));
  old.finish();
  await first;
  assert.equal(plugin.playback.requestId, current.id);
  assert.equal(context.nodes.length, 0);
  current.onAudio(packet(0, 0.24, current.id));
  current.finish();
  await second;
  assert.equal(context.nodes.length, 1);
  plugin.onunload();
});

test("the panel stays speaking after synthesis completes and returns to idle after the last audio packet", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  const statusBar = fakeElement();
  plugin.playback.player.createContext = () => context;
  plugin.playback.attachStatusBar(statusBar);
  plugin.bridge.speak = async (input, handlers) => {
    handlers.onStarted(1);
    handlers.onAudio(packet(0, 0.24, input.id));
    handlers.onAudio(packet(0, 0.24, input.id));
  };
  await plugin.speakSelection();

  const [first, last] = context.nodes;
  assert.match(statusBar.className, /is-speaking/);
  context.currentTime = last.when;
  first.onended();
  assert.match(statusBar.className, /is-speaking/);
  context.currentTime = last.when + last.buffer.duration + 0.001;
  last.onended();
  assert.match(statusBar.className, /is-idle/);
});

test("status controls stay mounted across pause, skip, settings changes and Stop", async () => {
  const plugin = createPlugin();
  const context = fakeContext();
  const status = fakeElement();
  plugin.playback.player.createContext = () => context;
  plugin.playback.attachStatusBar(status);
  plugin.playback.configure(plugin.settings, plugin.ui);
  const [play, next, stop, speed, volume] = status.buttons;
  const saves = [];
  plugin.saveData = async (settings) => { saves.push({ ...settings }); };
  const skipped = [];
  plugin.bridge.skip = (id, index) => skipped.push([id, index]);
  plugin.bridge.speak = async (input, handlers) => {
    handlers.onStarted(2);
    handlers.onAudio(packet(0, 0.24, input.id));
    handlers.onAudio(packet(1, 0.24, input.id));
  };
  await plugin.speakSelection();
  const id = plugin.playback.requestId;
  assert.ok(id);
  play.onclick();
  assert.match(status.className, /is-paused/);
  await plugin.updateSettings({ uiLanguage: "en" });
  assert.equal(plugin.playback.requestId, id);
  assert.equal(play.title, "Resume playback");
  assert.equal(status.spans["voxtream3-tts-indicator__label"].text, "Reading paused");
  next.onclick();
  assert.deepEqual(skipped, [[id, 0]]);
  assert.ok(next.disabled);
  speed.onclick();
  volume.onclick();
  assert.equal(speed.text, "1.15x");
  assert.equal(volume.text, "80%");
  assert.equal(context.gain.gain.value, 0.8);
  assert.equal(saves.at(-1).playbackRate, 1.15);
  assert.equal(saves.at(-1).volume, 0.8);
  await plugin.updateSettings({ showSpeakerStatus: false });
  assert.equal(status.hidden, true);
  await plugin.updateSettings({ showSpeakerStatus: true });
  assert.equal(status.hidden, false);
  stop.onclick();
  assert.match(status.className, /is-idle/);
  assert.equal(plugin.playback.requestId, null);
  assert.equal(status.buttons.length, 6);
  assert.equal(status.buttons[0], play);
  plugin.onunload();
  assert.equal(context.state, "closed");
});

test("prefers Markdown selection and only reads DOM selection from the main window", (context) => {
  const mainWindow = {
    getSelection: () => " Выделение PDF в основном окне ",
    activeWindow: { getSelection: () => assert.fail("Detached window must not be queried") }
  };
  globalThis.window = mainWindow;
  context.after(() => { delete globalThis.window; });
  assert.equal(getSelectedText({ workspace: workspace(" Markdown ") }), "Markdown");
  assert.equal(getSelectedText({ workspace: workspace(null) }), "Выделение PDF в основном окне");
  mainWindow.getSelection = () => null;
  assert.equal(getSelectedText({ workspace: workspace(null) }), "");
});

test("real core handles silent warmup, PDF and Stop → Play in one Python process", {
  timeout: 130_000, skip: process.env.VOXTREAM3_LIVE !== "1"
}, async (testContext) => {
  const root = resolve(import.meta.dirname, "..");
  const plugin = createPlugin();
  const context = fakeContext();
  const voiceFile = process.env.VOXTREAM3_TEST_VOICE_FILE;
  const status = fakeElement();
  plugin.playback.attachStatusBar(status);
  const [play, , , , , unload] = status.buttons;
  const model = status.spans["voxtream3-tts-indicator__model"];
  plugin.getPluginDirectory = () => process.env.VOXTREAM3_TEST_PLUGIN_DIR ?? root;
  plugin.settings.pythonCommand = process.env.TEST_PYTHON ?? join(root, ".venv",
    ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  if (voiceFile) Object.assign(plugin.settings, { voice: "custom", voiceFile });
  plugin.app.workspace = workspace(null);
  let selected = "Это текст, выделенный в PDF. ".repeat(12).trim();
  globalThis.window = { getSelection: () => selected, setTimeout, clearTimeout };
  testContext.after(() => { delete globalThis.window; });
  plugin.playback.player.createContext = () => context;
  const requests = [];
  let signalFirstPlayback;
  const firstPlayback = new Promise((resolve) => { signalFirstPlayback = resolve; });
  const speak = plugin.bridge.speak.bind(plugin.bridge);
  plugin.bridge.speak = (input, handlers) => {
    const start = performance.now();
    const request = { input, firstPacket: null, done: speak(input, {
      ...handlers, onAudio: (chunk) => {
        request.firstPacket ??= (performance.now() - start) / 1000;
        handlers.onAudio(chunk);
        if (requests.length > 1) {
          if (context.nodes.length) signalFirstPlayback(true);
          plugin.bridge.consumed(chunk.requestId);
        }
      }
    }) };
    requests.push(request);
    return request.done;
  };
  Notice.messages.length = 0;
  try {
    assert.equal(model.text, "Модель не загружена");
    assert.ok(unload.disabled);
    plugin.updateSettings({ dictorEnabled: false });
    plugin.updateSettings({ dictorEnabled: true });
    const child = plugin.bridge.child;
    assert.equal(model.text, "Загрузка модели…");
    assert.equal(unload.disabled, false);
    await requests[0].done;
    assert.equal(model.text, "Модель загружена");
    assert.ok(child?.pid);
    assert.equal(context.nodes.length, 0);
    assert.deepEqual(Notice.messages, ["VoXtream3 готов к озвучке."]);
    const stopped = plugin.speakSelection();
    assert.equal(await Promise.race([firstPlayback, stopped.then(() => false)]), true);
    assert.equal(requests[1].input.text, selected);
    const stoppedNodes = [...context.nodes];
    assert.ok(stoppedNodes.length > 0);
    plugin.stop();
    await stopped;
    assert.equal(model.text, "Модель загружена");
    assert.ok(stoppedNodes.every((node) => node.stopped));

    selected = "Nach der Pause lese ich weiter.";
    plugin.settings.language = "de";
    await plugin.speakSelection();
    assert.equal(plugin.bridge.child, child);
    assert.equal(requests[2].input.text, selected);
    assert.equal(requests[2].input.language, "de");
    assert.ok(context.nodes.length > stoppedNodes.length);
    assert.ok(requests[0].firstPacket > requests[2].firstPacket);
    assert.ok(requests.every(({ input }) => input.voice === (voiceFile || "male")));
    assert.deepEqual(Notice.messages, ["VoXtream3 готов к озвучке."]);
    console.log(`Warmup first PCM: ${requests[0].firstPacket.toFixed(2)} s; Play after Stop: ${requests[2].firstPacket.toFixed(2)} s`);

    unload.onclick();
    assert.equal(model.text, "Модель не загружена");
    assert.equal(plugin.bridge.child, null);
    assert.equal(plugin.playback.requestId, null);
    assert.equal(plugin.settings.dictorEnabled, true);
    assert.equal(play.disabled, false);
    play.onclick();
    await new Promise(setImmediate);
    assert.equal(model.text, "Загрузка модели…");
    assert.notEqual(plugin.bridge.child, child);
    await requests[3].done;
    assert.equal(model.text, "Модель загружена");
    assert.equal(requests[3].input.text, selected);
    assert.deepEqual(Notice.messages, ["VoXtream3 готов к озвучке."]);
  } finally {
    plugin.onunload();
    await plugin.bridge.shutdownAndWait();
  }
});
