// The router as a role on the Roles page: Limeade's own (built in, never a file in the agents folder, so no
// worker is ever started on it), shown for what it does. Its model is the router model (Settings); its one
// editable part is his own routing notes, added to the shipped routing instructions and never replacing them,
// so a bad note can't break routing: an answer the notes spoil is asked again without them. Pure rules.

export const ROUTER_ROLE = {
  id: 'router',
  name: 'router',
  description: 'Reads each message you send the Assistant and passes it on: to the job whose question it answers, to a new worker, or to the Assistant itself.',
} as const

/** What it does, in plain words: the rules (no model) first, then the model's pick. */
export const ROUTER_RULES: readonly string[] = [
  'Small talk ("hi", "thanks") is answered at once.',
  'A message that says to keep or save it for later ("save this for later", "don\'t start this yet") goes to the Assistant, and nothing starts.',
  'A pasted code or key goes to the job that just asked for it.',
  '"What\'s running?" is answered at once from the jobs\' reports.',
  'Naming a job ("for the CSV job: …", "tell contacts to …") sends the message to that job.',
  'Anything about Limeade, this chat or the workers, or said to the Assistant itself, goes to the Assistant.',
  'A plain request for work ("Write …", "Fix …", "Have a worker …") starts a new worker, so the Assistant stays free to answer.',
  'Everything else goes to the routing model, which picks: an answer to a job\'s open question, new work (and its role), or the Assistant.',
  'If the model fails or can\'t be read, the Assistant answers. Nothing is ever dropped.',
]

export const MAX_NOTES = 2000

/** His notes as saved: trimmed text, '' for none. Throws a sentence when they can't be saved. */
export function cleanNotes(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v !== 'string') throw new Error('notes must be text or null')
  const t = v.replace(/\r\n?/g, '\n').trim()
  if (t.length > MAX_NOTES) throw new Error(`Keep the notes under ${MAX_NOTES} characters`)
  return t
}

/** The shipped instructions with his notes added; the reply format stays last, so it still governs. */
export function withNotes(system: string, notes: string): string {
  const n = notes.trim()
  if (!n) return system
  return `${system}\n\nThe user's own routing notes (follow them where they fit; they never change the JSON reply format above):\n${n}\n\nReply with the JSON only.`
}

/** Does the answer hold a JSON object the router can read? (One the notes spoiled doesn't.) */
export function readable(answer: string): boolean {
  try {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '')
    return !!j && typeof j === 'object' && !Array.isArray(j)
  } catch {
    return false
  }
}
