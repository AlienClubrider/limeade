import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { FirstReadyVoice, SpeechTexts, speechLines } from '../src/domain/speech.ts'
import { PiperVoice } from '../src/adapters/piper-voice.ts'
import { KokoroVoice } from '../src/adapters/kokoro-voice.ts'
import type { Voice } from '../src/ports.ts'

test('speech lines: one per paragraph or line, tidied, blank ones dropped', () => {
  assert.deepEqual(speechLines('Hello   there.\n\n\n  Second\tline.  \nThird'), ['Hello there.', 'Second line.', 'Third'])
  assert.deepEqual(speechLines('   \n\n'), [])
})

test('speech lines are cut at a word when the text is too long', () => {
  assert.deepEqual(speechLines('one two three\nfour five', 9), ['one two'])
  assert.deepEqual(speechLines('one two\nthree four five', 12), ['one two', 'three'])
  assert.deepEqual(speechLines('abcdefghij', 4), ['abcd'])
})

test('speech texts: kept by id for a while, oldest dropped when full', () => {
  let t = 0
  let n = 0
  const s = new SpeechTexts({ newId: () => `id${++n}`, ttlMs: 1000, max: 2, now: () => t })
  assert.equal(s.add('  '), null)
  const a = s.add('first')!
  const b = s.add('second')!
  assert.deepEqual(s.get(a), ['first'])
  s.add('third')
  assert.equal(s.get(a), null) // the oldest went
  assert.deepEqual(s.get(b), ['second'])
  t = 2000
  assert.equal(s.get(b), null) // expired
  assert.equal(s.get('nope'), null)
})

const voiceDir = process.env.VOICE_DIR || join(homedir(), '.local/share/limeade/voice')
const piper = new PiperVoice({ dir: voiceDir })

test('a missing voice is not ready', () => {
  assert.equal(new PiperVoice({ dir: '/nonexistent' }).ready(), false)
  assert.equal(new KokoroVoice({ dir: '/nonexistent' }).ready(), false)
})

test('the first installed voice reads; none installed is not ready', async () => {
  const fake = (name: string, ready: boolean): Voice => ({
    ready: () => ready,
    speak: async function* () { yield new TextEncoder().encode(name) },
  })
  const read = async (v: Voice) => {
    let s = ''
    for await (const c of v.speak(['hi'], new AbortController().signal)) s += new TextDecoder().decode(c)
    return s
  }
  assert.equal(await read(new FirstReadyVoice([fake('kokoro', true), fake('piper', true)])), 'kokoro')
  assert.equal(await read(new FirstReadyVoice([fake('kokoro', false), fake('piper', true)])), 'piper')
  const none = new FirstReadyVoice([fake('kokoro', false)])
  assert.equal(none.ready(), false)
  assert.equal(await read(none), '')
})

const kokoro = new KokoroVoice({ dir: voiceDir })

test('Kokoro makes MP3 as it goes', { skip: !kokoro.ready() && `no Kokoro in ${voiceDir} (limeade voice)` }, async () => {
  const chunks: Uint8Array[] = []
  for await (const c of kokoro.speak(['Hello from Limeade. A second sentence.'], new AbortController().signal)) chunks.push(c)
  const mp3 = Buffer.concat(chunks)
  assert.ok(mp3.length > 4000, `only ${mp3.length} bytes`)
  assert.ok(mp3.subarray(0, 3).toString() === 'ID3' || (mp3[0] === 0xff && (mp3[1]! & 0xe0) === 0xe0))
})

test('Piper makes MP3 as it goes', { skip: !piper.ready() && `no voice in ${voiceDir} (limeade voice)` }, async () => {
  const chunks: Uint8Array[] = []
  for await (const c of piper.speak(['Hello from Limeade.', 'A second line.'], new AbortController().signal)) chunks.push(c)
  const mp3 = Buffer.concat(chunks)
  assert.ok(mp3.length > 4000, `only ${mp3.length} bytes`)
  // An MP3 frame sync (or an ID3 tag) at the start.
  assert.ok(mp3.subarray(0, 3).toString() === 'ID3' || (mp3[0] === 0xff && (mp3[1]! & 0xe0) === 0xe0))
})

test('stopping Piper ends the audio early', { skip: !piper.ready() && 'no voice' }, async () => {
  const stop = new AbortController()
  let got = 0
  for await (const c of piper.speak(Array(40).fill('This is a long reply that keeps going for quite a while.'), stop.signal)) {
    got += c.length
    stop.abort()
  }
  assert.ok(got > 0 && got < 200_000)
})
