// Reading a reply aloud: the lines the voice gets, and the short-lived handles the page's <audio> plays.

import type { Voice } from '../ports.ts'

/** About 20 minutes of speech; more than that is cut at a word. */
export const SPEECH_MAX_CHARS = 20_000

/**
 * Plain text to the lines a voice reads, one paragraph or line each (the voice starts on the first while the
 * rest wait, so playback starts fast). Whitespace is tidied; the whole is cut at `max` characters, at a word.
 */
export function speechLines(text: string, max = SPEECH_MAX_CHARS): string[] {
  const lines: string[] = []
  let left = max
  for (const raw of String(text ?? '').split(/\n+/)) {
    let line = raw.replace(/\s+/g, ' ').trim()
    if (!line) continue
    if (line.length > left) {
      const cut = line.slice(0, left)
      const space = cut.lastIndexOf(' ')
      line = (space > 0 ? cut.slice(0, space) : cut).trim()
      if (line) lines.push(line)
      break
    }
    lines.push(line)
    left -= line.length
    if (left <= 0) break
  }
  return lines
}

/**
 * Text waiting to be read, by a random id: the page posts the text, then points an <audio> at the id (a URL
 * can't carry a long reply). Each lives `ttlMs` so the player can fetch it again (a reload, a seek); at most
 * `max` are kept, the oldest going first.
 */
export class SpeechTexts {
  private readonly texts = new Map<string, { lines: string[]; at: number }>()
  private readonly ttlMs: number
  private readonly max: number
  private readonly now: () => number
  private readonly newId: () => string

  constructor(o: { newId: () => string; ttlMs?: number; max?: number; now?: () => number }) {
    this.newId = o.newId
    this.ttlMs = o.ttlMs ?? 30 * 60_000
    this.max = o.max ?? 50
    this.now = o.now ?? Date.now
  }

  /** Keeps the text's lines and returns their id, or null when there's nothing to read. */
  add(text: string): string | null {
    const lines = speechLines(text)
    if (!lines.length) return null
    this.prune()
    while (this.texts.size >= this.max) this.texts.delete(this.texts.keys().next().value!)
    const id = this.newId()
    this.texts.set(id, { lines, at: this.now() })
    return id
  }

  get(id: string): string[] | null {
    this.prune()
    return this.texts.get(id)?.lines ?? null
  }

  private prune() {
    const old = this.now() - this.ttlMs
    for (const [id, t] of this.texts) if (t.at < old) this.texts.delete(id)
  }
}

/** The first of several voices that's installed (the smoother one first, a lighter one as the fallback). */
export class FirstReadyVoice implements Voice {
  private readonly voices: readonly Voice[]

  constructor(voices: readonly Voice[]) {
    this.voices = voices
  }

  ready(): boolean {
    return this.voices.some((v) => v.ready())
  }

  speak(lines: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array> {
    const v = this.voices.find((x) => x.ready())
    return v ? v.speak(lines, signal) : (async function* () {})()
  }
}
