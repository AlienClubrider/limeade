// The read-aloud voice: Piper (offline neural TTS, https://github.com/OHF-Voice/piper1-gpl) makes raw speech
// line by line, and ffmpeg turns it into MP3 as it comes, so a long reply starts playing in about a second.
// Nothing leaves this computer. `limeade voice` installs both pieces into `dir`.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Voice } from '../ports.ts'

/** The voice `limeade voice` installs: clear US English, medium size (63 MB, faster than real time on a CPU). */
export const DEFAULT_VOICE = 'en_US-lessac-medium'

export class PiperVoice implements Voice {
  private readonly piper: string
  private readonly model: string
  private readonly ffmpeg: string

  constructor(o: { dir: string; voice?: string; ffmpeg?: string }) {
    this.piper = join(o.dir, 'venv', 'bin', 'piper')
    this.model = join(o.dir, `${o.voice ?? DEFAULT_VOICE}.onnx`)
    this.ffmpeg = o.ffmpeg ?? 'ffmpeg'
  }

  ready(): boolean {
    return existsSync(this.piper) && existsSync(this.model) && existsSync(`${this.model}.json`)
  }

  private sampleRate(): number {
    try {
      return Number(JSON.parse(readFileSync(`${this.model}.json`, 'utf8')).audio?.sample_rate) || 22050
    } catch {
      return 22050
    }
  }

  async *speak(lines: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array> {
    const quiet = { ...process.env, DO_NOT_TRACK: '1', HF_HUB_DISABLE_TELEMETRY: '1' }
    const piper = spawn(this.piper, ['-m', this.model, '--output-raw'], { stdio: ['pipe', 'pipe', 'ignore'], env: quiet })
    const mp3 = spawn(this.ffmpeg, ['-v', 'error', '-f', 's16le', '-ar', String(this.sampleRate()), '-ac', '1', '-i', 'pipe:0',
      '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const stop = () => { piper.kill('SIGKILL'); mp3.kill('SIGKILL') }
    signal.addEventListener('abort', stop, { once: true })
    piper.stdout.pipe(mp3.stdin)
    // A missing program shows as no audio (the stream just ends), never as a crash.
    piper.on('error', () => mp3.kill('SIGKILL'))
    mp3.on('error', () => piper.kill('SIGKILL'))
    piper.stdin.on('error', () => {})
    mp3.stdin.on('error', () => {})
    piper.stdin.end(lines.map((l) => l.replace(/\n/g, ' ')).join('\n') + '\n')
    try {
      for await (const chunk of mp3.stdout) yield chunk as Uint8Array
    } finally {
      signal.removeEventListener('abort', stop)
      stop()
    }
  }
}
