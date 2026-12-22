import argparse
import base64
import json
import subprocess
import sys
import tempfile
from pathlib import Path
from queue import Queue
from statistics import median
from threading import Thread
from time import perf_counter
from typing import NamedTuple


_TEXT = (
    "Человек сидел очень высоко. Кто бы думал, что в девятнадцатом веке будет так. "
    "Мы проверяем, как быстро диктор может начать говорить."
)


class Measurement(NamedTuple):
    first_audio: float
    duration: float
    audio_seconds: float


def _playable_seconds(event: dict) -> float:
    data = base64.b64decode(event["audioBase64"], validate=True)
    assert all((
        event["mimeType"] == "audio/pcm",
        event["channels"] == 1,
        event["sampleFormat"] == "s16le",
        len(data) % 2 == 0,
    ))
    return len(data) / (event["sampleRate"] * 2)


def _send(process, message: dict) -> None:
    process.stdin.write(json.dumps(message) + "\n")
    process.stdin.flush()


def _measure(process, lines: Queue, index: int) -> Measurement:
    request_id = f"bench-pcm-{index}"
    start = perf_counter()
    params = {"text": _TEXT, "language": "ru", "voice": "male", "cleanup": True, "audioMode": "pcm"}
    _send(process, {"action": "speak", "id": request_id, "params": params})
    first = None
    audio_seconds = 0.0
    while True:
        event = lines.get(timeout=max(0.01, 150 - (perf_counter() - start)))
        if event is None:
            raise RuntimeError("Python-процесс завершился до выдачи аудио.")
        if event["id"] != request_id:
            continue
        if event["event"] == "audio":
            if first is None:
                first = perf_counter() - start
            audio_seconds += _playable_seconds(event)
            _send(process, {"action": "consumed", "id": request_id})
        elif event["event"] == "error":
            raise RuntimeError(event["error"])
        elif event["event"] == "completed":
            if first is None or audio_seconds <= 0:
                raise RuntimeError("Бенчмарк не получил аудио.")
            return Measurement(first, perf_counter() - start, audio_seconds)


def benchmark(runner: Path | None, repeats: int) -> None:
    lines: Queue = Queue()
    command = [sys.executable, "-u", str(runner)] if runner else [sys.executable, "-P", "-u", "-m", "tts_core"]
    with tempfile.TemporaryFile() as logs, subprocess.Popen(
        command, cwd=runner.parent if runner else None,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=logs, text=True, encoding="utf-8",
    ) as process:
        def read_events() -> None:
            try:
                for line in process.stdout:
                    lines.put(json.loads(line))
            finally:
                lines.put(None)

        reader = Thread(target=read_events, daemon=True)
        reader.start()
        try:
            cold = _measure(process, lines, 0)
            print(f"  cold/pcm: first={cold.first_audio:.3f}s total={cold.duration:.3f}s", flush=True)
            samples = [_measure(process, lines, index) for index in range(1, repeats + 1)]
            first = median(sample.first_audio for sample in samples)
            rtf = median(sample.duration / sample.audio_seconds for sample in samples)
            print(f"  warm/pcm: first={first:.3f}s RTF={rtf:.3f} ({repeats} runs)", flush=True)
        finally:
            process.terminate()
            reader.join(timeout=2)


def main() -> None:
    parser = argparse.ArgumentParser(description="Замер первого аудио и real-time factor на фиксированной русской фразе.")
    parser.add_argument("--baseline", type=Path, help="Путь к предыдущему скрипту запуска с поддержкой PCM.")
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats должен быть больше нуля")
    if args.baseline is not None:
        print("Baseline", flush=True)
        benchmark(args.baseline.resolve(), args.repeats)
    print("Current", flush=True)
    benchmark(None, args.repeats)


if __name__ == "__main__":
    main()
