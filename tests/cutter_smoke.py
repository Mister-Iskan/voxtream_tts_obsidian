import runpy
import sys
from pathlib import Path


archive, source, rate, destination = sys.argv[1:]
cutter = runpy.run_path(archive)
clip = Path(destination)
inputs = ["-f", "s16le", "-ar", rate, "-ac", "1", "-i", source]
cutter["encode_clip"](clip, inputs, 3000, mono=True)
duration = cutter["measure_clip"](clip, mono=True)
if abs(duration - 3000) > 100:
    raise RuntimeError(f"Expected a 3 second MP3, got {duration} ms")
