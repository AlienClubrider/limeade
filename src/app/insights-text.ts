// Insights: the text a trace points at (a chat message, a step's masked command, a brief file, a worker's
// report line), looked up where it lives. Traces never hold it (DESIGN-insights.md §1). Used by
// GET /insights/text and, in process, by checks and the judge (§12).

import { promises as fs } from 'node:fs'
import { HubError } from './conversations.ts'
import type { HomeFiles } from '../ports.ts'
import type { StatusLine } from '../domain/workers.ts'
import { cutText, TEXT_MAX, type TextRef } from '../domain/trace-text.ts'

interface Deps {
  /** A chat's messages; throws when the chat is gone. */
  chat(id: string): { messages: { id: string; text: string; steps?: { text: string }[] }[] }
  files?: Pick<HomeFiles, 'resolveFile'> | null
  /** A worker's status report lines, oldest first. */
  reports?: { statusLines(slug: string): Promise<StatusLine[]> } | null
}

export class InsightsText {
  private d: Deps
  constructor(d: Deps) {
    this.d = d
  }

  /** At most 20k characters. Throws a 404 HubError, saying why, when the text is gone. */
  async get(ref: TextRef): Promise<{ text: string; truncated: boolean }> {
    if (ref.kind === 'file') {
      const path = this.d.files ? await this.d.files.resolveFile(ref.path) : null
      if (!path) throw new HubError(404, 'That file is gone or is not inside your home folder')
      const fh = await fs.open(path, 'r')
      try {
        const buf = Buffer.alloc(TEXT_MAX * 4 + 4)
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
        const cut = cutText(buf.subarray(0, bytesRead).toString('utf8'))
        return { text: cut.text, truncated: cut.truncated || bytesRead === buf.length }
      } finally { await fh.close() }
    }
    if (ref.kind === 'report') {
      const lines = this.d.reports ? await this.d.reports.statusLines(ref.worker).catch(() => []) : []
      const line = lines[ref.index]
      if (!line) throw new HubError(404, 'That report is no longer in the worker’s records')
      return cutText(line.text)
    }
    let chat
    try { chat = this.d.chat(ref.chat) } catch { throw new HubError(404, 'This chat was deleted') }
    const msg = chat.messages.find((x) => x.id === ref.id)
    if (!msg) throw new HubError(404, 'This chat message was deleted')
    if (ref.kind === 'message') return cutText(msg.text)
    const step = msg.steps?.[ref.index]
    if (!step) throw new HubError(404, 'That step is no longer in the chat')
    return cutText(step.text)
  }

  /** The text, or null when it's gone (checks and the judge go on without it). */
  async find(ref: TextRef | null | undefined): Promise<string | null> {
    if (!ref) return null
    try {
      return (await this.get(ref)).text
    } catch {
      return null
    }
  }
}
