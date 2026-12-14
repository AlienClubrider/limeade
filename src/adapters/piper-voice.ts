// The light read-aloud voice: Piper (offline neural TTS, https://github.com/OHF-Voice/piper1-gpl) makes raw
// speech line by line, and ffmpeg turns it into MP3 as it comes, so a long reply starts playing in under a
// second. Nothing leaves this computer. `limeade voice piper` installs it into `dir`; read aloud uses it when
// the smoother Kokoro voice (kokoro-voice.ts) isn't installed.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Voice } from '../ports.ts'

/** The voice `limeade voice piper` installs: clear US English, medium size (63 MB, faster than real time on a CPU). */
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

  speak(lines: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array> {
    return rawSpeechToMp3({ cmd: this.piper, args: ['-m', this.model, '--output-raw'], rate: this.sampleRate(), ffmpeg: this.ffmpeg }, lines, signal)
  }
}

/**
 * Runs a voice program that reads lines on stdin and writes raw 16-bit mono speech on stdout, and ffmpeg
 * turns that into MP3 as it comes. A missing program shows as no audio (the stream just ends), never as a crash.
 */
export async function* rawSpeechToMp3(
  v: { cmd: string; args: string[]; rate: number; ffmpeg: string },
  lines: readonly string[],
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const quiet = { ...process.env, DO_NOT_TRACK: '1', HF_HUB_DISABLE_TELEMETRY: '1' }
  const voice = spawn(v.cmd, v.args, { stdio: ['pipe', 'pipe', 'ignore'], env: quiet })
  // No input probing: raw input needs none, and probing holds back the first second or so of audio.
  const mp3 = spawn(v.ffmpeg, ['-v', 'error', '-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0', '-f', 's16le', '-ar', String(v.rate), '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const stop = () => { voice.kill('SIGKILL'); mp3.kill('SIGKILL') }
  signal.addEventListener('abort', stop, { once: true })
  voice.stdout.pipe(mp3.stdin)
  voice.on('error', () => mp3.kill('SIGKILL'))
  mp3.on('error', () => voice.kill('SIGKILL'))
  voice.stdin.on('error', () => {})
  mp3.stdin.on('error', () => {})
  voice.stdin.end(lines.map((l) => l.replace(/\n/g, ' ')).join('\n') + '\n')
  try {
    for await (const chunk of mp3.stdout) yield chunk as Uint8Array
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}
