// The Claude models Claude Code offers, read from the Claude ACP adapter's session/new: its "model" choices,
// labelled by Claude Code itself ("Opus 5.6 · For complex work…"). No API call and no prompt: nothing is spent.

import type { ClaudeModel } from '../domain/models.ts'
import type { ClaudeModelSource } from '../ports.ts'

/** The model choices in a session/new answer, without "Default" (the picker has its own default). */
export function listedClaudeModels(opened: any): ClaudeModel[] {
  const opts = Array.isArray(opened?.configOptions) ? opened.configOptions : []
  const choice = opts.find((c: any) => c?.category === 'model' || c?.id === 'model')
  const values = Array.isArray(choice?.options) ? choice.options.flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o])) : []
  return values
    .filter((o: any) => typeof o?.value === 'string' && /^[a-z][a-z0-9.\-[\]]*$/i.test(o.value) && o.value !== 'default')
    .map((o: any) => {
      const label = String(o.name ?? o.value)
      const desc = typeof o.description === 'string' ? o.description : ''
      const hint = desc.includes(' · ') ? desc.slice(desc.indexOf(' · ') + 3) : desc === label ? '' : desc
      return { alias: o.value, label, hint }
    })
}

/** Reads the list by opening (and closing) one ACP session: `open` returns session/new's answer. */
export class AcpClaudeModels implements ClaudeModelSource {
  private readonly open: () => Promise<{ opened?: any; steps: readonly { ok: boolean; detail: string }[] }>
  constructor(open: AcpClaudeModels['open']) {
    this.open = open
  }

  async list(): Promise<ClaudeModel[]> {
    const r = await this.open()
    const models = listedClaudeModels(r.opened)
    if (!models.length) throw new Error(r.steps.find((s) => !s.ok)?.detail ?? 'Claude Code listed no models')
    return models
  }
}
