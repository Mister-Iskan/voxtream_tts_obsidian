import argparse
import wave
from base64 import b64decode
from collections import defaultdict, deque
from pathlib import Path
from queue import Empty, Queue
from statistics import median
from time import perf_counter
from typing import NamedTuple
from unittest.mock import patch

import numpy as np
from tts_core.cleanup import prepare_text_for_tts
from tts_core.protocol import SpeakCommand, SpeakParams
from tts_core.runtime import VoXtreamAPI

CASES = {
    "short": "Человек сидел очень высоко. Он смотрел, как солнце садится за реку.",
    "mixed": (
        "В 19 веке значение было меньше 3, а затем выросло до 429. "
        "Откройте документацию JavaScript и найдите описание Redis. "
        "Человек сидел очень высоко и перечитывал пример."
    ),
    "pdf": (
        "Журнал скользящих интервалов хранит временные метки запросов. "
        "Если новая запись появилась на границе окна, счётчик фиксированных интервалов может допустить лишний запрос. "
        "Чтобы избежать этого эффекта, приложение сверяется с журналом перед каждым ответом. "
        "Временные метки часто хранятся в упорядоченных мно-\nжествах Redis. "
        "Когда приходит очередной запрос, приложение сначала удаляет просроченные записи. "
        "Затем программа сравнивает количество оставшихся записей с допустимым пределом. "
        "Если в журнале есть свободное место, приложение сохраняет новую отметку времени и принимает запрос. "
        "Если выделенный предел уже исчерпан, приложение возвращает отказ и предлагает повторить попытку позже. "
        "У такого подхода есть особенность: журнал занимает больше памяти, чем простой счётчик. "
        "Для проверки последней строки оставим контрольную фразу: зелёный трамвай вернулся в депо."
    ),
}
PLAYER_START_LEAD = 0.015
SOUND_RMS = 32768 * 10 ** (-38 / 20)
REQUEST_TIMEOUT = 180


class Sample(NamedTuple):
    groups: int
    dispatch_s: float
    first_packet: float
    audible_start: float
    wall_s: float
    audio_s: float
    gap_s: float
    seam_s: float


def speak(request_id: str, text: str) -> SpeakCommand:
    params = SpeakParams(text=text, language="ru", voice="male", cleanup=True)
    return SpeakCommand(id=request_id, params=params)


def whole_block(request: SpeakParams) -> list[str]:
    return [prepare_text_for_tts(request.text)]


def sound_span(pcm: bytes, sample_rate: int) -> tuple[float, float] | None:
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    window = sample_rate // 100
    if not samples.size:
        return None
    windows = np.pad(samples, (0, -len(samples) % window)).reshape(-1, window)
    active = np.flatnonzero(np.mean(windows ** 2, axis=1) >= SOUND_RMS ** 2)
    if not active.size:
        return None
    return active[0] / 100, min((active[-1] + 1) / 100, len(samples) / sample_rate)


def save_audio(directory: Path, name: str, pcm: list[bytes], sample_rate: int) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    with wave.open(str(directory / f"{name}.wav"), "wb") as target:
        target.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
        target.writeframes(b"".join(pcm))


def collect(runtime: VoXtreamAPI, events: Queue, request: SpeakCommand, *, paced: bool,
            audio_dir: Path | None = None) -> Sample:
    start = perf_counter()
    request.execute(runtime)
    deadline = start + REQUEST_TIMEOUT
    credits = deque()
    groups = defaultdict(list)
    first_packet = audible = play_end = None
    audio_s = gap_s = 0.0
    expected_groups = sample_rate = dispatched = None

    while True:
        now = perf_counter()
        while credits and credits[0] <= now:
            credits.popleft()
            runtime.consumed(request.request_id)
        if now >= deadline:
            runtime.cancel(request.request_id)
            raise TimeoutError(request.request_id)
        wake = min(deadline, credits[0]) if credits else deadline
        try:
            received, event = events.get(timeout=max(0, wake - now))
        except Empty:
            continue
        if event["id"] != request.request_id:
            continue
        if event["event"] == "error":
            raise RuntimeError(event["error"])
        if event["event"] == "started":
            expected_groups = event["totalSentences"]
            dispatched = received - start
        if event["event"] == "completed":
            break
        if event["event"] != "audio":
            continue
        assert event["mimeType"] == "audio/pcm" and event["sampleFormat"] == "s16le" and event["channels"] == 1
        sample_rate = event["sampleRate"]
        pcm = b64decode(event["audioBase64"], validate=True)
        duration = len(pcm) / (sample_rate * 2)
        scheduled = received + PLAYER_START_LEAD if play_end is None or received > play_end else play_end
        if play_end is not None:
            gap_s += scheduled - play_end
        play_end = scheduled + duration
        if first_packet is None:
            first_packet = received - start
        if audible is None and (span := sound_span(pcm, sample_rate)) is not None:
            audible = scheduled - start + span[0]
        groups[event["sentenceIndex"]].append(pcm)
        audio_s += duration
        if paced:
            credits.append(play_end)
        else:
            runtime.consumed(request.request_id)

    assert first_packet is not None and audible is not None and expected_groups is not None and dispatched is not None
    assert list(groups) == list(range(expected_groups))
    seam_s = 0.0
    previous_tail = None
    for chunks in groups.values():
        pcm = b"".join(chunks)
        span = sound_span(pcm, sample_rate)
        if span is None:
            raise RuntimeError(f"No audible signal in a group: {request.request_id}")
        if previous_tail is not None:
            seam_s += previous_tail + span[0]
        previous_tail = len(pcm) / (sample_rate * 2) - span[1]
    if audio_dir is not None:
        save_audio(audio_dir, request.request_id, [pcm for group in groups.values() for pcm in group], sample_rate)
    return Sample(expected_groups, dispatched, first_packet, audible, received - start, audio_s, gap_s, seam_s)


def stop_and_restart(runtime: VoXtreamAPI, events: Queue) -> Sample:
    request = speak("stop", CASES["pdf"])
    request.execute(runtime)
    deadline = perf_counter() + REQUEST_TIMEOUT
    while True:
        _, event = events.get(timeout=max(0.01, deadline - perf_counter()))
        if event["id"] != request.request_id:
            continue
        if event["event"] == "error":
            raise RuntimeError(event["error"])
        if event["event"] == "completed":
            raise RuntimeError("The Stop probe completed before emitting PCM")
        if event["event"] == "audio":
            break
    runtime.cancel(request.request_id)
    return collect(runtime, events, speak("replacement", CASES["short"]), paced=False)


def report(name: str, samples: list[Sample]) -> None:
    print(
        f"{name:<22} groups={samples[0].groups}  first={median(s.first_packet for s in samples):.3f}s  "
        f"audible~={median(s.audible_start for s in samples):.3f}s  "
        f"wall={median(s.wall_s for s in samples):.3f}s  audio={median(s.audio_s for s in samples):.2f}s  "
        f"gaps={median(s.gap_s for s in samples):.3f}s  seam_silence~={median(s.seam_s for s in samples):.3f}s",
        flush=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="А/Б: текущие PCM-чанки против цельного блока, без правки плагина.")
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--case", action="append", choices=CASES, help="Ограничить прогон выбранными текстами.")
    parser.add_argument("--paced", action="store_true", help="Подтверждать пакеты по часам плеера на 1×.")
    parser.add_argument("--audio-dir", type=Path, help="Сохранить WAV для ручного прослушивания вне замера.")
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats должен быть больше нуля")
    events = Queue()
    runtime = VoXtreamAPI(lambda event: events.put((perf_counter(), event)))
    short = speak("cold", CASES["short"])
    strategies = {"current": runtime.prepare_playback_groups, "whole": whole_block}
    print("Playback-paced" if args.paced else "Immediate acknowledgements", flush=True)
    try:
        report("cold/short", [collect(runtime, events, short, paced=args.paced)])
        from torch import manual_seed

        for case in args.case or CASES:
            text = CASES[case]
            samples = {strategy: [] for strategy in strategies}
            for index in range(args.repeats):
                order = tuple(strategies) if index % 2 == 0 else tuple(reversed(strategies))
                for strategy in order:
                    manual_seed(43 + index)
                    request = speak(f"{case}-{strategy}-{index + 1}", text)
                    split = strategies[strategy]
                    assert " ".join(split(request.params)) == prepare_text_for_tts(text)
                    with patch.object(runtime, "prepare_playback_groups", split):
                        sample = collect(runtime, events, request, paced=args.paced, audio_dir=args.audio_dir)
                    samples[strategy].append(sample)
                    report(f"{case}/{strategy}/{index + 1}", [sample])
            if args.repeats > 1:
                for strategy, values in samples.items():
                    report(f"{case}/{strategy}/median", values)
        if args.paced:
            for strategy, split in strategies.items():
                with patch.object(runtime, "prepare_playback_groups", split):
                    replacement = stop_and_restart(runtime, events)
                print(f"stop/{strategy}: next started={replacement.dispatch_s:.3f}s "
                      f"next audible~={replacement.audible_start:.3f}s", flush=True)
    finally:
        runtime.close()


if __name__ == "__main__":
    main()
