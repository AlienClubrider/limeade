// The read-aloud voice: Kokoro-82M (offline neural TTS, Apache-2.0, https://huggingface.co/hexgrad/Kokoro-82M)
// run through kokoro-onnx in its own Python venv. kokoro-speak.py reads a sentence at a time and ffmpeg turns
// the raw speech into MP3 as it comes, so a reply starts playing in about a second. Nothing leaves this
// computer. `limeade voice` installs it into `dir`.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Voice } from '../ports.ts'
import { rawSpeechToMp3 } from './piper-voice.ts'

/** A warm, smooth US English female voice (Kokoro's best-rated). */
export const DEFAULT_KOKORO_VOICE = 'af_heart'
export const KOKORO_MODEL = 'kokoro-v1.0.onnx'
export const KOKORO_VOICES = 'voices-v1.0.bin'

export class KokoroVoice implements Voice {
  private readonly python: string
  private readonly model: string
  private readonly voices: string
  private readonly voice: string
  private readonly ffmpeg: string

  constructor(o: { dir: string; voice?: string; ffmpeg?: string }) {
    this.python = join(o.dir, 'kokoro-venv', 'bin', 'python')
    this.model = join(o.dir, KOKORO_MODEL)
    this.voices = join(o.dir, KOKORO_VOICES)
    this.voice = o.voice ?? DEFAULT_KOKORO_VOICE
    this.ffmpeg = o.ffmpeg ?? 'ffmpeg'
  }

  ready(): boolean {
    return existsSync(this.python) && existsSync(this.model) && existsSync(this.voices)
  }

  speak(lines: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array> {
    const script = join(import.meta.dirname, 'kokoro-speak.py')
    return rawSpeechToMp3({ cmd: this.python, args: ['-I', script, this.model, this.voices, this.voice], rate: 24_000, ffmpeg: this.ffmpeg }, lines, signal)
  }
}
