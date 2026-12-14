# Limeade's Kokoro read-aloud voice (kokoro-voice.ts runs it): reads lines on stdin and writes 24 kHz mono
# 16-bit speech on stdout, a sentence at a time, so the first words play while the rest are still being made.
# Usage: python -I kokoro-speak.py <model.onnx> <voices.bin> <voice>
import os, re, sys

os.environ.setdefault("DO_NOT_TRACK", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

import numpy as np
import onnxruntime as ort
from kokoro_onnx import Kokoro

model, voices, voice = sys.argv[1], sys.argv[2], sys.argv[3]
opts = ort.SessionOptions()
opts.intra_op_num_threads = 4  # about half this kind of box: fast enough (3x real time), leaves room for the rest
opts.inter_op_num_threads = 1
opts.log_severity_level = 3
kokoro = Kokoro.from_session(ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"]), voices)
out = sys.stdout.buffer
pause = np.zeros(int(24000 * 0.12), dtype="<i2").tobytes()

for line in sys.stdin:
    for sentence in re.split(r"(?<=[.!?;:])\s+", line.strip()):
        if not sentence:
            continue
        samples, _ = kokoro.create(sentence, voice=voice, speed=1.0, lang="en-us")
        out.write((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes() + pause)
        out.flush()
