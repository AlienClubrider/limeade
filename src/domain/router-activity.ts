// The router's steps as the Assistant chat's activity line shows them: where his message went and why, in a few words.

import type { RouteDecision, RouterJob } from './router.ts'

/** One step on the activity line: who did it, what, and (for a routing decision) why in a few words. */
export interface ActivityStep {
  who: 'Router' | 'Assistant'
  text: string
  why?: string
}

/** The routing log's reason, in a few plain words ('' when it says nothing he'd care about). */
export function whyWords(reason: string): string {
  if (reason.endsWith(':needs-work')) return 'needs real work'
  if (reason.startsWith('rule:named')) return 'you named the job'
  const words: Record<string, string> = {
    'rule:small-talk': 'small talk',
    'rule:pasted': 'a pasted code',
    'rule:assistant': 'only the Assistant can do it',
    'rule:meta': 'about Limeade',
    'rule:to-you': 'said to the Assistant',
    'rule:steer': 'into its running turn',
    'rule:status': 'you asked how jobs stand',
    'rule:move': 'you said it was for another job',
    'rule:work': 'new work',
    'rule:more-work': 'new work',
    'rule:first': 'new work',
    'rule:first+classifier': 'a quick question',
    'classifier:new': 'new work',
    'classifier:answer': 'answers its question',
    'classifier:busy-question': 'a question about a busy job',
    'assistant-first': 'a question or follow-up',
  }
  return words[reason] ?? ''
}

/** Where a decision sent his message, as a step: "→ Assistant", "→ Shop codes", "→ new job: Logo ideas". */
export function routedStep(d: RouteDecision, jobs: readonly RouterJob[]): ActivityStep {
  const title = (id: string) => jobs.find((j) => j.chatId === id)?.title ?? 'a job'
  const r = d.route
  const text =
    r.kind === 'assistant' ? '→ Assistant'
    : r.kind === 'job' ? `→ ${title(r.chatId)}`
    : r.kind === 'move' ? `→ ${title(r.chatId)} (moved)`
    : r.kind === 'new' ? `→ new job: ${r.title}`
    : r.kind === 'status' ? 'Answering how your jobs stand'
    : 'Answering it itself'
  const why = whyWords(d.reason)
  return { who: 'Router', text, ...(why ? { why } : {}) }
}
