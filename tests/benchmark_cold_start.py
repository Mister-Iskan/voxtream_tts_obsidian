import argparse
import sys
from collections import defaultdict
from contextlib import closing, nullcontext
from functools import partial
from pathlib import Path
from threading import Event
from time import perf_counter
from unittest.mock import patch

TEXT = {
    "ru": "Человек сидел очень высоко. Он смотрел, как солнце садится за реку.",
    "en": "The man was sitting very high up. He watched the sun set over the river.",
}
CALLS = {
    ("tts_core.synthesis.voxtream_bootstrap", "_ensure_espeak"): "eSpeak checks",
    ("tts_core.synthesis.speaker_encoder", "_verified_speaker_checkpoint"): "Verify speaker encoder weights",
    ("tts_core.synthesis.speaker_encoder", "_create_speaker_encoder"): "ONNX speaker encoder init",
    ("voxtream.utils.generator.setup", "load_generator_model"): "VoXtream model init",
    ("voxtream.utils.generator.setup", "build_generator_model"): "Build VoXtream model",
    ("voxtream.utils.generator.setup", "load_generator_weights"): "Load PyTorch weights",
    ("voxtream.utils.gguf.backend", "patch_model_with_gguf"): "Initialize GGUF stacks",
    ("voxtream.generator", "load_silero_vad"): "Silero VAD init",
    ("silero_vad.model", "load_silero_vad"): "Silero VAD init",
    ("voxtream.generator", "encode_prompt"): "Encode reference voice",
    ("voxtream.utils.generator.prompt", "encode_audio_prompt"): "Mimi encode reference",
    ("voxtream.utils.generator.prompt", "extract_speaker_template"): "Compute speaker embedding",
    ("voxtream.utils.generator.prompt", "prepare_prompt"): "Prepare synthesis prompt",
    ("voxtream.utils.generator.text", "prepare_non_streaming_text"): "Prepare phonemes",
    ("voxtream.utils.text.ru.stress", "load"): "RuAccent init",
    ("ruaccent.ruaccent", "load"): "RuAccent.load",
}
IMPORTS = {"torch", "voxtream.generator", "nltk", "onnxruntime", "ruaccent", "huggingface_hub", "llama_cpp"}


class StartupProfile:
    def __init__(self) -> None:
        self.active = {}
        self.samples = defaultdict(list)
        self.traced_imports = set()
        self.accent_frame = None

    def record(self, frame, event, _result) -> None:
        if event == "return":
            if frame is self.accent_frame:
                self.accent_frame = None
            pending = self.active.pop(frame, None)
            if pending is not None:
                label, started = pending
                self.samples[label].append(perf_counter() - started)
            return
        if event != "call":
            return
        key = frame.f_globals.get("__name__"), frame.f_code.co_name
        label = CALLS.get(key)
        if key == ("importlib._bootstrap", "_find_and_load"):
            imported = frame.f_locals.get("name")
            if imported in IMPORTS and imported not in self.traced_imports:
                self.traced_imports.add(imported)
                label = f"Import {imported}"
        if key == ("voxtream.model", "__init__") and type(frame.f_locals.get("self")).__name__ == "Model":
            label = "Construct PyTorch model"
        if key == ("voxtream.utils.generator.setup", "load_mimi_model"):
            label = "Mimi decoder init" if frame.f_locals.get("gguf") else "Mimi prompt encoder init"
        if key == ("ruaccent.ruaccent", "load"):
            self.accent_frame = frame
        if self.accent_frame is not None and key == ("json", "load"):
            name = getattr(frame.f_locals.get("fp"), "name", None)
            if name is not None:
                label = f"RuAccent JSON: {Path(name).name}"
        if key == ("onnxruntime.capi.onnxruntime_inference_collection", "_create_inference_session"):
            name = getattr(frame.f_locals.get("self"), "_model_path", None)
            if name is not None:
                label = f"ONNX session: {Path(name).name}"
        if label is not None:
            self.active[frame] = (label, perf_counter())

    def report(self) -> None:
        print("Nested timings (do not sum):")
        for label, rows in sorted(self.samples.items(), key=lambda row: -sum(row[1])):
            print(f"  {sum(rows):6.3f}s  {label} ({len(rows)} call(s))")


def first_packet(engine, packetize, language: str, initial_ms: int) -> float:
    cancel = Event()
    start = perf_counter()
    with closing(engine.iter_pcm(TEXT[language], language, "male", cancel)) as frames:
        with closing(packetize(frames, engine.sample_rate, fast_start=True)) as packets:
            pcm = next(packets)
            elapsed = perf_counter() - start
            if len(pcm) < engine.sample_rate * 2 * initial_ms // 1000:
                raise RuntimeError(f"The first PCM packet is shorter than {initial_ms} ms")
    return elapsed


def measure(language: str, *, trace: bool, ruaccent_threads: int | None) -> None:
    profile = StartupProfile()
    start = perf_counter()
    if trace:
        sys.setprofile(profile.record)
    try:
        from tts_core import const
        from tts_core.audio import pcm_packets
        from tts_core.synthesis.voxtream_bootstrap import create_voxtream_wrapper

        runner_ready = perf_counter()
        engine = create_voxtream_wrapper()
        engine_ready = perf_counter()
        accent_override = nullcontext()
        if ruaccent_threads is not None:
            from voxtream.utils.text.ru import stress

            accent_override = patch.object(stress, "load", partial(stress.load, threads=ruaccent_threads))
        with accent_override:
            since_engine = perf_counter() - engine_ready + first_packet(engine, pcm_packets, language, const.PCM_START_MS)
    finally:
        if trace:
            sys.setprofile(None)
    print(f"language={language} trace={trace} ruaccent_threads={ruaccent_threads}", flush=True)
    print(f"runtime import: {runner_ready - start:.3f}s", flush=True)
    print(f"engine init:    {engine_ready - runner_ready:.3f}s", flush=True)
    print(f"first request:  {since_engine:.3f}s after engine init", flush=True)
    print(f"cold first PCM: {engine_ready - start + since_engine:.3f}s", flush=True)
    print(f"warm first PCM: {first_packet(engine, pcm_packets, language, const.PCM_START_MS):.3f}s", flush=True)
    if trace:
        profile.report()


def main() -> None:
    parser = argparse.ArgumentParser(description="Профиль первого PCM в свежем Python-процессе.")
    parser.add_argument("--language", choices=TEXT, default="ru")
    parser.add_argument("--no-trace", action="store_true", help="Контрольный замер без профилирования вызовов.")
    parser.add_argument("--ruaccent-threads", type=int, help="Ограничение потоков RuAccent только в этом прогоне.")
    args = parser.parse_args()
    if args.ruaccent_threads is not None and (args.language != "ru" or args.ruaccent_threads < 1):
        parser.error("--ruaccent-threads требует русский язык и положительное число")
    measure(args.language, trace=not args.no_trace, ruaccent_threads=args.ruaccent_threads)


if __name__ == "__main__":
    main()
