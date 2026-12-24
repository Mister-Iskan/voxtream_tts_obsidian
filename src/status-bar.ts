import { setIcon } from "obsidian";
import { UiText } from "./i18n";
import type { ModelState, SpeakerState } from "./types";

interface Controls {
  playPause: () => void;
  next: () => void;
  stop: () => void;
  unload: () => void;
  speed: () => void;
  volume: () => void;
}

export function createSpeakerStatus(element: HTMLElement, controls: Controls) {
  element.empty();
  const summary = element.createSpan({ cls: "voxtream3-tts-indicator__summary" });
  summary.createSpan({ cls: "voxtream3-tts-indicator__dot" });
  const copy = summary.createSpan({ cls: "voxtream3-tts-indicator__copy" });
  const model = copy.createSpan({ cls: "voxtream3-tts-indicator__model", attr: { role: "status" } });
  const playback = copy.createSpan({ cls: "voxtream3-tts-indicator__playback" });
  const label = playback.createSpan({ cls: "voxtream3-tts-indicator__label" });
  const progress = playback.createSpan({ cls: "voxtream3-tts-indicator__meta" });
  const waves = summary.createSpan({ cls: "voxtream3-tts-waves" });
  waves.setAttr("aria-hidden", "true");
  for (let index = 0; index < 4; index++) waves.createSpan();

  const buttons = element.createDiv({ cls: "voxtream3-tts-controls" });
  function button(action: () => void, icon?: string) {
    const control = buttons.createEl("button", {
      cls: "voxtream3-tts-control", attr: { type: "button" }
    });
    if (icon) setIcon(control, icon);
    control.onclick = action;
    return control;
  }

  const play = button(controls.playPause);
  const next = button(controls.next, "skip-forward");
  const stop = button(controls.stop, "square");
  const speed = button(controls.speed);
  const volume = button(controls.volume);
  const unload = button(controls.unload, "power");
  speed.addClass("voxtream3-tts-control--speed");
  volume.addClass("voxtream3-tts-control--volume");
  unload.addClass("voxtream3-tts-control--power");
  let ui = new UiText("ru");
  let modelState: ModelState = "cold";

  function describe(control: HTMLButtonElement, name: string, tooltip = name) {
    control.setAttr("aria-label", name);
    control.title = tooltip;
  }

  function translate() {
    const { strings } = ui;
    element.lang = ui.locale;
    element.dir = ui.direction;
    describe(next, strings.next);
    describe(stop, strings.stop);
    describe(speed, strings.cycleSpeed);
    describe(volume, strings.cycleVolume);
    describe(unload, strings.unload, strings.unloadHint);
    setModelState(modelState);
  }

  function setModelState(state: ModelState) {
    modelState = state;
    model.setText(ui.strings[state]);
    model.setAttr("data-state", state);
    unload.disabled = state === "cold";
  }
  translate();

  let previous: SpeakerState | undefined;
  let previousProgress: string | undefined;
  return {
    setModelState,
    configure(show: boolean, rate: number, level: number, text: UiText) {
      if (ui.language !== text.language) {
        ui = text;
        translate();
        previous = undefined;
      }
      element.toggle(show);
      speed.setText(`${Number(rate.toFixed(2))}x`);
      volume.setText(`${Math.round(level * 100)}%`);
    },
    update(state: SpeakerState, current: number, total: number, canSkip = false) {
      if (state !== previous) {
        previous = state;
        element.className = `voxtream3-tts-indicator is-${state}`;
        const { strings } = ui;
        label.setText(state === "loading" ? strings.loadingAudio : strings[state]);
        const speaking = state === "speaking";
        waves.toggle(speaking);
        setIcon(play, speaking ? "pause" : "play");
        describe(play, speaking ? strings.pause : state === "paused" ? strings.resume : strings.speak);
        play.disabled = state === "loading";
        stop.disabled = state === "idle";
      }
      const position = total ? `${current}/${total}` : "";
      if (position !== previousProgress) {
        progress.setText(position);
        progress.toggle(Boolean(position));
        previousProgress = position;
      }
      next.disabled = !canSkip;
    }
  };
}
