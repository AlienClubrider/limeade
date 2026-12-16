// The router role's page: what it does, the model it runs on (the router model, the same one Settings sets),
// the shipped routing instructions, and his own notes on top of them (saved in the hub's settings).

import { opensAnswerPrompt, type RouterJob } from '../domain/router.ts'
import { cleanNotes, ROUTER_ROLE, ROUTER_RULES } from '../domain/router-role.ts'
import type { KeyValue } from '../ports.ts'
import type { RouterModel, RouterView } from './router-model.ts'

export const NOTES_KEY = 'routerNotes'

interface Deps {
  settings: KeyValue
  model: Pick<RouterModel, 'view'>
  /** The roles a new job may get (the routing instructions list them). */
  roles: () => Promise<string[]>
}

export interface RouterRoleView {
  id: string
  name: string
  description: string
  builtin: true
  rules: readonly string[]
  /** The shipped instructions the routing model gets (as when a job waits on his answer). */
  instructions: string
  /** His notes added to them; '' for none (the shipped default). */
  notes: string
  model: RouterView
}

export class RouterRole {
  private d: Deps
  constructor(d: Deps) {
    this.d = d
  }

  /** His notes; '' when none or the saved value can't be used (routing then runs as shipped). */
  notes(): string {
    try {
      return cleanNotes(this.d.settings.get()[NOTES_KEY] ?? '')
    } catch {
      return ''
    }
  }

  async view(): Promise<RouterRoleView> {
    const [roles, model] = await Promise.all([this.d.roles().catch(() => []), this.d.model.view()])
    // One stand-in waiting job, so the instructions show the "answers a job's question" choice too.
    const waiting: RouterJob = { chatId: '', title: '', said: [], busy: false, lastReply: '' }
    const instructions = opensAnswerPrompt('', [waiting], roles).system
    return { ...ROUTER_ROLE, builtin: true, rules: ROUTER_RULES, instructions, notes: this.notes(), model }
  }

  /** Saves his notes; null or '' resets to the shipped default. */
  async setNotes(v: unknown): Promise<RouterRoleView> {
    await this.d.settings.set(NOTES_KEY, cleanNotes(v))
    return this.view()
  }
}
