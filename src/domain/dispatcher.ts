// The dispatcher (ROUTER_ASSISTANT=dispatch): one fast model call splits his message into its separate asks and
// says where each goes: the job already on it (only a clear instruction for its own work, or his answer to its
// question), a new worker, a quick answer, or the Assistant (questions, talk, feedback and what needs its tools).
// Limeade then runs each part itself, with no Assistant turn in between.
// Pure rules here; the hub side is app/assistant-router.ts. Design: docs/designs/dispatcher.md.

import { FOR_USER } from './control-tools.ts'
import { questionIn, titleOf, type RouterJob } from './eval-router.ts'
import { waitingJobs } from './router.ts'

/** One part of his message and where it goes. `text` is his own words for that part. */
export type DispatchPart =
  | { to: 'job'; chatId: string; text: string }
  | { to: 'new'; title: string; role?: string; text: string }
  | { to: 'answer'; text: string }
  | { to: 'assistant'; text: string }

/** Words of keeping things rather than doing them ("this is info for later", "jot these down", "not starting them yet"). */
const MAYBE_LATER = /\b(?:(?:this|these|those|them|it|info|information|notes|ideas) for later|as (?:just )?(?:an? )?(?:information|info|notes?|reference)|remember (?:this|these|those|them|it)|(?:write|written|note|jot)(?: (?:this|these|those|them|it|all))? down|jot|hang on to|hold off|park|fyi|not (?:start|do)ing|not something to|(?:don['’]?t|do not) (?:start|do|build|begin|work|want)\b[^.!?\n]{0,40}\byet)\b/i

/**
 * Told only about a message with such words: in every prompt it moved unrelated messages (about 142 of 176 labelled
 * ones right instead of 151, 2026-12-24). The plain wordings never get here (`savesForLater`).
 */
const LATER_NOTE =
  'First decide whether he is asking for work now or only wants things kept for later ("keep this as info for now", "save this for later", "not starting these yet"). If he wants a list kept, the whole message is one part to "assistant", which saves it, even when each item reads like work: no item on it is "new" or a job\'s. If he asks for work now and only leaves some of it for later ("just add the button for now, the rest another day"), route it as usual. '

/** `text`: his message, for what is only said when its words call for it. */
export function dispatchSystem(roles: readonly string[], text = ''): string {
  return (
    'You are the dispatcher in the user\'s one chat. He often sends several asks in one message. Split it into its separate asks and say where each goes. ' +
    'Reply with JSON only, no prose: {"parts":[{"to": <where>, "text": "<his words for this part>", "title": "<2-5 word title, new only>", "role": "<new only>"}]}. ' +
    '"to" is one of: a job number from the list (only a clear instruction or change for that job\'s own work, or his answer to the question it asked him); ' +
    `"new" (work no listed job is on: a new worker does it; role from: ${roles.join('; ') || 'none'}; "general" when none clearly fits); ` +
    '"answer" (a quick question answerable right now from general knowledge alone: arithmetic, a definition, a settled fact; small talk; never when it needs his files, apps, accounts, the web or anything current); ' +
    '"assistant" (his Assistant, who answers him now: a question he wants answered that is not a request for work: about a job\'s progress or result ("did you publish it?", "is it done?"), about how things work, or anything else; asking for its thoughts, ideas or opinion ("any thoughts on a name?", "what do you think?"); talking or thinking out loud ("we can talk about names now, right?"); a complaint or feedback about the Assistant, the chat or how things are going ("what are you doing", "why no feedback"); a reminder, a schedule or recurring job, the backlog, stopping or restarting workers; a note or preference with nothing to do yet; or a reply to what the Assistant itself last told him). ' +
    'Rules: copy his words for each part exactly, keeping words the part needs from the rest of the message (the app, file or folder it is about). ' +
    'Most messages are one ask, however long or rambling: then reply with one part. Split only when he clearly asks for two or more different things that different workers could do. Steps of one piece of work ("do X, then test it and deploy") and his thinking out loud around one ask stay one part. ' +
    'A job gets only more of its own work: a clear instruction or change to what it is making or made, or his answer to its question. A question, remark or complaint goes to "assistant" even when a job on the same topic is open or working. A new feature or fix on the same app or topic that it is not doing is "new". ' +
    'Work on something a working job is doing goes to that job, even if he doesn\'t name it; a pronoun follow-up ("make it bigger") goes to the job whose reply he read last (marked). ' +
    'A short reply while a job waits on his answer answers that job. A request for work, even phrased as "can you…?" or "have someone…", is work, not a question; but asking whether something was done ("did you publish it?", "is it pushed yet?") is a question. ' +
    'A question about what the Assistant or this chat said or did before ("did you give…", "did you send…", "last time", "what you told me", "you said…", "did you get my message") is one part to "assistant", with its topic words ("also for the new UI, did you describe every page last time?" is all one question): never split its topic off as new work. ' +
    (MAYBE_LATER.test(text) ? LATER_NOTE : '') +
    'A message with an instruction for a job and a question is split: the instruction to the job, the question to "assistant". When unsure whether his words to a job\'s topic are an instruction for it or talk, they are "assistant".'
  )
}

/** His message and the open jobs (numbered, most recently talked to last), for the one dispatch call. */
export function dispatchPrompt(text: string, jobs: readonly RouterJob[], assistantLast = '', newest = Math.max(0, ...jobs.map((j) => j.repliedAt ?? 0))): string {
  const list = jobs.map((j, i) => {
    const q = j.report?.state === 'needs-decision' ? j.report.text.replace(FOR_USER, '').trim().slice(0, 200) : questionIn(j.lastReply)
    const state = j.busy ? ' (working)' : q ? ' (waiting on his answer)' : ''
    const read = newest > 0 && j.repliedAt === newest ? ' (its reply is the last thing he read)' : ''
    const told = !q && j.lastReply.trim() ? ` — it last said: ${j.lastReply.replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''
    return `${i + 1}. ${j.title}${state}${read}: he asked ${j.said.map((s) => s.replace(/\s+/g, ' ').slice(0, 240)).join(' / ')}${q ? ` — it asked him: ${q}` : told}`
  })
  const said = assistantLast.replace(/\s+/g, ' ').trim().slice(0, 400)
  return [jobs.length ? 'Open jobs (last = most recently talked to):' : 'No open jobs.', ...list, ...(said ? ['', `The Assistant itself last told him: ${said}`] : []), '', `His message: ${text}`].join('\n')
}

/**
 * He is asking, not telling: a question word first ("did you publish it", "what are you doing"), or a "?" on words that
 * aren't a request ("any thoughts on a name?"). "Can you…?" and "have someone…" are requests for work.
 */
export function asks(text: string): boolean {
  const t = text.trim().replace(/^(?:(?:so|ok|okay|and|but|also|hey|oh)[\s,]+)+/i, '')
  if (/^(?:is|are|did|does|do you|has|have you|was|were|what|how|where|when|why|which|who)\b/i.test(t)) return true
  return /\?\s*$/.test(t) && !/^(?:can|could|would|will|please|have|get|let'?s|make|add|fix|build|write|go)\b/i.test(t)
}

const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? [])

/** Is `part` his words (most of its words are in his message)? A model that rewrote him fails this. */
export function hisWords(part: string, message: string): boolean {
  const have = new Set(tokens(message))
  const t = tokens(part)
  return t.length > 0 && t.filter((w) => have.has(w)).length / t.length >= 0.7
}

/**
 * The dispatcher's answer as parts, or null when it is unreadable (the caller hands the whole message to the
 * Assistant). A part not in his words falls back to his whole message when it is the only part; a bad job number
 * makes that part new work.
 */
export function readDispatch(answer: string, text: string, jobs: readonly RouterJob[], roles: readonly string[]): DispatchPart[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '')
  } catch {
    return null
  }
  const list = (raw as { parts?: unknown })?.parts
  if (!Array.isArray(list) || !list.length) return null
  const parts: DispatchPart[] = []
  for (const p of list as { to?: unknown; text?: unknown; title?: unknown; role?: unknown }[]) {
    let words = typeof p?.text === 'string' && p.text.trim() ? p.text.trim() : ''
    if (!words || !hisWords(words, text)) {
      if (list.length > 1) return null
      words = text.trim()
    }
    if (list.length === 1) words = text.trim()
    const to = p.to
    const n = typeof to === 'number' ? to : typeof to === 'string' && /^\d+$/.test(to.trim()) ? Number(to) : NaN
    // A question to a job that isn't waiting on his answer is his Assistant's to answer now, never parked on the job.
    // (In a split message, a part that only asks is his Assistant's too, not a new worker's.)
    if (Number.isInteger(n) && n >= 1 && n <= jobs.length && asks(words) && !waitingJobs(jobs).includes(jobs[n - 1]!)) parts.push({ to: 'assistant', text: words })
    else if (list.length > 1 && to !== 'answer' && asks(words)) parts.push({ to: 'assistant', text: words })
    else if (Number.isInteger(n) && n >= 1 && n <= jobs.length) parts.push({ to: 'job', chatId: jobs[n - 1]!.chatId, text: words })
    else if (to === 'answer') parts.push({ to: 'answer', text: words })
    else if (to === 'assistant') parts.push({ to: 'assistant', text: words })
    else {
      const title = typeof p.title === 'string' && p.title.trim() ? p.title.trim().slice(0, 60) : titleOf(words)
      const role = typeof p.role === 'string' && roles.includes(p.role) ? p.role : undefined
      parts.push({ to: 'new', title, text: words, ...(role ? { role } : {}) })
    }
  }
  // Two parts for the same job are one message to it.
  const merged: DispatchPart[] = []
  for (const p of parts) {
    const same = merged.find((m) => m.to === p.to && (p.to !== 'job' || (m as { chatId: string }).chatId === p.chatId) && p.to !== 'new')
    if (same) same.text = `${same.text}\n\n${p.text}`
    else merged.push(p)
  }
  return merged
}

/** Words that say nothing about which job he means: fillers, and what he says about any work at all. */
const NO_TOPIC = new Set((
  'a an and any are as at be been but by can could did do does done for from get go got had has have he her here him his how i if in into is it its just let like ' +
  'me more my no not now of off ok okay on one or our out please she should so some than that the their them then there these they thing things this those to too ' +
  'up us use want was we well were what when where which who why will with work working works would yes you your also again about actually after all already always another ' +
  'back because before being both check come comes different done each else even ever every find first fix give goes going gonna good great help instead issue job keep ' +
  'know last long look looks made make makes making maybe mean message messages much need needs never new next nice only other over part put ' +
  'really right same say said see send sent show since something still stuff such sure take tell test thank thanks think thought through time today tomorrow try two until ' +
  'very wait way while worker without wrong add added adding change changes update user users'
).split(' '))

const LINK = /\bhttps?:\/\/\S+/gi
const stem = (w: string) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w)
/** The words of `s` that name a topic, in order (links left out: their ids and hosts name nothing). */
const topics = (s: string) => tokens(s.replace(LINK, ' ').replace(/['’]\w+/g, '')).filter((w) => w.length > 1 && !NO_TOPIC.has(w)).map(stem)

/** "Come back with learning from this as well", "another one", "same for this", "this one too": more of what was just said. */
const MORE_OF_THAT = /\bas well\b|\b(?:this|that|these|those|it|one|ones) (?:too|also)\b|\banother one\b|\bone more\b|\b(?:the )?same (?:for|with|thing) (?:this|that|these|those|here|it)\b|\b(?:this|that) one\b/i

/**
 * Is a message the model sent to a job clearly that job's own? It is when it shares its topic: a word of the job's
 * title or of its last question, two of what it was asked, or one that comes up there again and again. A follow-up
 * with no topic ("make it bigger") is the job's only when that job spoke last. `talking`: the Assistant itself spoke last, so "this as well" is about what it said unless he names
 * the job. Anything else is not clearly the job's, however few or new the open jobs are: the Assistant's (2026-12-28:
 * a video link with "learning from this as well" went to the only open job, a dice app's name list).
 */
export function clearlyForJob(words: string, job: RouterJob, o: { spokeLast: boolean; talking: boolean }): boolean {
  const his = [...new Set(topics(words))]
  const title = topics(`${job.title} ${questionIn(job.lastReply) ?? ''}`)
  const named = his.filter((w) => title.includes(w)).length
  // (One shared word can be chance: "a list of these as well" is not the job "paste a list of names".)
  if (o.talking && MORE_OF_THAT.test(words)) return named >= 2
  if (named) return true
  const asked = topics(job.said.join(' '))
  const shared = his.filter((w) => asked.includes(w))
  if (shared.length >= 2 || shared.some((w) => asked.filter((a) => a === w).length >= 3)) return true
  return o.spokeLast && !o.talking
}

/** A new worker's brief note when his message had other parts: the whole message, as background. */
export function splitNote(text: string, part: string, n: number): string {
  return n > 1 && part.trim() !== text.trim() ? `\n\n(His whole message, for context only; other workers have the other parts: ${text.slice(0, 1500)})` : ''
}

/** A typed quote at the top of his message ("> a line of its reply" then his words): the quoted lines, or null. */
export function quoteIn(text: string): string | null {
  const lines = text.split('\n')
  const q: string[] = []
  for (const l of lines) {
    if (/^\s*>/.test(l)) q.push(l.replace(/^\s*>\s?/, ''))
    else break
  }
  const rest = lines.slice(q.length).join('\n').trim()
  const quote = q.join(' ').replace(/\s+/g, ' ').trim()
  return quote.length >= 8 && rest ? quote : null
}

const plain = (s: string) => s.replace(/[*_`#>\[\]()]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()

/** The chat whose reply he quoted (its newest reply containing the quote), or null. */
export function quotedChat(quote: string, chats: readonly { id: string; replies: readonly string[] }[]): string | null {
  const q = plain(quote).replace(/(?:…|\.\.\.)$/, '').trim()
  if (q.length < 8) return null
  return chats.find((c) => c.replies.some((r) => plain(r).includes(q)))?.id ?? null
}
