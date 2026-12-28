// The router Assistant (the default; ROUTER_ASSISTANT=0 turns it off): each message to the Assistant's chat goes, without an
// Assistant turn, to (a) the worker already on that job, (b) a new worker, or (c) the router itself for
// "what's running". Rules first, then a fast classifier. Pure rules here; the hub wiring is
// app/assistant-router.ts. Builds on the eval router's rules (domain/eval-router.ts).

import { FOR_USER, isForUser } from './control-tools.ts'
import { endsWithQuestion } from './inbox.ts'
import type { Message } from './chat.ts'
import { asksHim, handsBack, questionIn, readRoute, ruleRoute, titleOf, type Route, type RouterJob } from './eval-router.ts'

export type { Route, RouterJob }

/** The app router's routes: the eval router's, and the Assistant's own business (a real Assistant turn). */
export type AppRoute = Route | { kind: 'assistant' } | { kind: 'answer' }

/** Why a message went where it did, kept in the routing log. */
export interface RouteDecision {
  route: AppRoute
  /** 'rule:status', 'rule:move', 'rule:named', 'rule:first', 'classifier', 'classifier:unreadable', 'classifier:failed'. */
  reason: string
  role?: string
}

/** "for the CSV job: …", "CSV job: …", "re CSV: …": the user names the job himself. */
const NAMED = /^\s*(?:(?:for|re|to|(?:a\s+)?change of plan (?:on|for)|about)\s+(?:the\s+)?)(.{2,60}?)(?:\s+(?:job|one))?\s*[:,\-–]\s+\S/i
const NAMED_JOB = /^\s*(?:the\s+)?(.{2,60}?)\s+job\s*[:\-–]\s+\S/i

/** Words that name nothing: "the CSV one" names the CSV job, not every job with "one" in it. */
const STOP = /\b(?:one|job|thing|that|this|the|for|work|task)\b/gi

const titleWords = (s: string) => new Set(s.toLowerCase().replace(STOP, ' ').match(/[a-z0-9]{3,}/g) ?? [])

/**
 * The job he names ("for the CSV job: …", "tell contacts to …"): only by its title, never a word from its brief,
 * and only a distinctive match: at least half the words he used are in that one job's title, and no other job's
 * title matches as well. "For the printing, no." names no job just because a brief mentions The Printing Pixel.
 */
export function jobTitled(name: string, jobs: readonly RouterJob[]): RouterJob | null {
  const want = titleWords(name)
  if (!want.size) return null
  const scored = jobs.map((j) => ({ j, n: [...titleWords(j.title)].filter((w) => want.has(w)).length })).sort((a, b) => b.n - a.n)
  const [best, next] = scored
  if (!best || best.n * 2 < want.size || best.n === 0 || (next && next.n === best.n)) return null
  return best.j
}

/** What only the Assistant can do (its tools): monitors and reminders, the backlog, stopping or restarting workers. */
const ASSISTANT = /\b(?:remind me|every (?:morning|day|evening|night|week|weekday|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|each (?:morning|day|evening|week)|let me know when|watch for|(?:the|my|to the|on the) backlog|monitors?\b(?= (?:that|to|for|which))|(?:stop|restart|cancel|kill) (?:the |that |this |all (?:the )?)?(?:[\w-]+ )?(?:workers?|jobs?)\b|nothing (?:for you )?to do (?:yet|for now|right now)|no action needed)/i

/** About Limeade, the router or this chat itself ("you didn't respond", "fix the wrong chats"): the Assistant knows the context. */
const META = /\b(?:router|limeade|wrong (?:chats?|jobs?|workers?)|did you (?:do|fix|get|see|finish) (?:it|that|this)|you (?:didn'?t|did not|don'?t|do not|never) (?:respond|reply|answer|get back)|no (?:reply|response|answer) (?:to|from)|(?:running|old|open|finished) workers|workers? (?:still )?running|answer me|steering|evalu?a\w*|evals?)\b/i

/** Small talk ("hello", "thanks"): answered in the Assistant chat, never a job. */
const SMALL_TALK = /^\s*(?:hi|hello|hey|hiya|yo|howdy|thanks|thank you|thx|ty|ok|okay|k|cool|nice|great|good (?:morning|afternoon|evening|night)|morning|night|you there|are you there)(?:\s+(?:there|again|so much|a lot|limeade|assistant))?\s*[.!?]*\s*$/i

/** A pasted code, key or token: one long run with no spaces. */
const PASTED = /^\s*[\w#.~+/=:-]{16,}\s*$/
/** A reply or ask that wants something pasted back. */
const WANTS_PASTE = /\b(?:code|token|key|paste|sign[- ]?in|log ?in|auth\w*|password|passcode|otp|verification|url|link)\b/i

/** A pasted code goes to the job that last asked for one (its newest reply or open question mentions it), else the Assistant. */
function pastedTo(jobs: readonly RouterJob[]): RouteDecision {
  // Only a job waiting on him (an open question) that asked for it: a mere mention of a token elsewhere doesn't count.
  const asking = waitingJobs(jobs)
    .filter((j) => WANTS_PASTE.test(`${j.report?.state === 'needs-decision' ? j.report.text : ''} ${j.lastReply}`))
    .sort((a, b) => (b.repliedAt ?? 0) - (a.repliedAt ?? 0))[0]
  return asking ? { route: { kind: 'job', chatId: asking.chatId }, reason: 'rule:pasted' } : { route: { kind: 'assistant' }, reason: 'rule:pasted' }
}

/** A question (not an instruction): "so everything is good and you're running local", "is it done?". */
export function isQuestion(text: string): boolean {
  const t = text.trim()
  return /\?\s*$/.test(t) || /^(?:so\s+|ok\s+|and\s+)?(?:is|are|did|does|(?:has|have) (?:you|it|they|we|he|she|the|that|this|my)|was|were|what|how|where|when|why|which|who|any|everything|all good|do you|can you tell)\b/i.test(t)
}

/** The deterministic routes (no model): status, a move, an explicitly named job, the first message. Null: ask the classifier. */
export function routeByRules(text: string, jobs: readonly RouterJob[]): RouteDecision | null {
  // ("Howdy." or "ok" while a job waits on his answer is that answer: the classifier's.)
  if (SMALL_TALK.test(text) && !waitingJobs(jobs).length) return { route: { kind: 'answer' }, reason: 'rule:small-talk' }
  if (PASTED.test(text) && !/^\d{1,6}$/.test(text.trim()) && /[a-z]/i.test(text) && /\d/.test(text)) return pastedTo(jobs)
  if (ASSISTANT.test(text)) return { route: { kind: 'assistant' }, reason: 'rule:assistant' }
  // (Paths and code don't count: "run it in /tmp/limeade-eval-x/work" is work, not a question about Limeade.)
  if (META.test(text.replace(/`[^`]*`/g, ' ').replace(/\S*[\/\\]\S*/g, ' '))) return { route: { kind: 'assistant' }, reason: 'rule:meta' }
  const m = NAMED.exec(text) ?? NAMED_JOB.exec(text)
  if (m && jobs.length) {
    const j = jobTitled(m[1]!, jobs)
    if (j) return { route: { kind: 'job', chatId: j.chatId }, reason: `rule:named "${m[1]!.trim()}"` }
  }
  const r = ruleRoute(text, jobs)
  if (!r) return null
  const reason = r.kind === 'status' ? 'rule:status' : r.kind === 'move' ? 'rule:move' : 'rule:first'
  return { route: r, reason }
}

export function classifierSystem(roles: readonly string[]): string {
  return (
    'You route a user\'s chat message to one of their running jobs, or to a new job. Reply with JSON only, no prose: ' +
    '{"job": <the job number it continues, answers or changes>}, ' +
    `{"new": "<a 2-5 word title for the new job>", "role": "<the role whose work this is, from: ${roles.join('; ') || 'none'}; \"general\" when none clearly fits>"}, ` +
    'or {"status": true} when it only asks how the jobs stand (a quick question that mentions the jobs in passing, like "while that\'s going: what\'s 2+2?", is new), ' +
    'or {"assistant": true} when it is about running the jobs themselves rather than doing work: a recurring or scheduled job, a reminder, the backlog, stopping or restarting a job, a question across several jobs (how they compare or relate), or a note with nothing to do yet (background, a preference). ' +
    'or {"answer": true} when it is a quick question that can be answered right now from general knowledge alone: arithmetic, a conversion, a definition, a spelling, a settled fact. Not when it needs his files, apps, accounts, this computer, the web, or anything current (news, prices, weather, today\'s date), and not when it asks for work to be done. ' +
    'A short reply (a word or a phrase) while jobs are waiting on his answer answers one of them: pick the job whose question it answers. ' +
    'Small talk (a greeting, thanks) is {"answer": true}, never new. A pasted code, key or link goes to the job that just asked for it. ' +
    'A message about Limeade, this chat or the routing itself ("you didn\'t respond", "did you do it", "fix the wrong chats") is {"assistant": true}. ' +
    'Only a message clearly about one job\'s work is a follow-up: a question or remark to you that names no job\'s topic is {"assistant": true}, even while a job is working. ' +
    'A message that refers to a job (by topic, file, "it", "that one"), answers a job\'s question or changes its work belongs to that job; ' +
    'A message that responds to what a job last told him (picks up its topic, or tells it to do something that reply raised, like "you run the login" after a reply about a login) belongs to that job, ' +
    'even if he talked to another job more recently. ' +
    'A pronoun follow-up about the work ("make it bigger", "use semicolons there") belongs to the job whose reply he read last (marked), else the job most recently talked to (the last one listed). ' +
    'A new request that only mentions an old job as background is new. Anything else is new.'
  )
}

/** The jobs, most recently talked to last, so "it" and "that" resolve to the last one. */
export function classifierPrompt(text: string, jobs: readonly RouterJob[], newest = Math.max(0, ...jobs.map((j) => j.repliedAt ?? 0))): string {
  const list = jobs.map((j, i) => {
    const q = j.report?.state === 'needs-decision' ? j.report.text.slice(0, 200) : questionIn(j.lastReply)
    const read = newest > 0 && j.repliedAt === newest ? ' (its reply is the last thing he read)' : ''
    const told = !q && j.lastReply.trim() ? ` — it last told him: ${j.lastReply.replace(/\s+/g, ' ').trim().slice(0, 240)}` : ''
    return `${i + 1}. ${j.title}${j.busy ? ' (working)' : ''}${read}: ${j.said.map((s) => s.slice(0, 300)).join(' / ')}${q ? ` — it asked the user: ${q}` : told}`
  })
  return ['Jobs (last = most recently talked to):', ...list, '', `Message: ${text}`].join('\n')
}

/** Words a real status question asks about, in its last clause ("quick one while that's going: what's 17% of 2,340?" has none). */
const STATUSY = /\b(?:running|status|progress|where|how(?:'s| is| are)|going on|updates?|news|done|finished|stand|jobs?|working on|doing|left)\b/i

const FILE = /[\w.-]+\.[a-z]{1,5}\b/gi
/** Names a file no job has mentioned. */
function namesNewFile(text: string, jobs: readonly RouterJob[]): boolean {
  const files = (text.match(FILE) ?? []).map((f) => f.toLowerCase())
  const known = jobs.map((j) => `${j.title} ${j.said.join(' ')}`).join(' ').toLowerCase()
  return files.length > 0 && files.every((f) => !known.includes(f))
}

/** "Also/and/then/plus …" naming files the job never mentioned. */
function addsNewFiles(text: string, job: RouterJob): boolean {
  if (!/^\s*(?:also|and|then|plus)\b/i.test(text)) return false
  const files = (text.match(FILE) ?? []).map((f) => f.toLowerCase())
  const known = `${job.title} ${job.said.join(' ')}`.toLowerCase()
  return files.length > 0 && files.every((f) => !known.includes(f))
}

/** The classifier's answer as a decision; anything unreadable is a new job (never a wrong existing one). */
export function readDecision(answer: string, text: string, jobs: readonly RouterJob[], roles: readonly string[]): RouteDecision {
  let route = readRoute(answer, text, jobs)
  // A status answer to a question about something else loses that question: only take it when it asks about the jobs.
  if (route.kind === 'status' && !STATUSY.test(text.split(/:\s+/).at(-1) ?? text)) route = { kind: 'new', title: titleOf(text) }
  // "Also, turn contacts.json into contacts.csv" is another ask, not more of a job that never named those files.
  if (route.kind === 'job' && addsNewFiles(text, jobs.find((j) => j.chatId === (route as { chatId: string }).chatId)!)) route = { kind: 'new', title: titleOf(text) }
  let role: string | undefined
  let readable = false
  try {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '') as { role?: unknown; job?: unknown; new?: unknown; status?: unknown }
    if ((j as { assistant?: unknown }).assistant === true) return { route: { kind: 'assistant' }, reason: 'classifier' }
    if ((j as { answer?: unknown }).answer === true) return { route: { kind: 'answer' }, reason: 'classifier' }
    readable = j.job !== undefined || j.new !== undefined || j.status === true
    if (typeof j.role === 'string' && roles.includes(j.role)) role = j.role
  } catch {}
  return { route, reason: readable ? 'classifier' : 'classifier:unreadable', ...(role && route.kind === 'new' ? { role } : {}) }
}

/** The one routing line the chat shows: his "that was for <job>" done. Other routes show nothing; he only wants the work. */
export function movedLine(chatId: string, jobs: readonly RouterJob[]): string {
  return `Moved → **${jobs.find((j) => j.chatId === chatId)?.title ?? 'that job'}**.`
}

/** What the router model says when a quick question needs real work after all: a job takes it. */
export const NEEDS_WORK = 'NEEDS_WORK'

/** The instant answer to a quick question, in the Assistant's voice; `NEEDS_WORK` when it can't be answered for sure. */
export function quickAnswerSystem(talk: string): string {
  return `You answer the user's quick question at once, as his Assistant, from general knowledge alone.${talk ? ` Follow these rules for how it talks to him:\n${talk}\n` : ' '}Give the answer itself, short and correct, with no offer or question after it. If you can't answer it for sure without his files, tools, the web or current information, reply with exactly ${NEEDS_WORK} and nothing else.`
}

/** Marks the router's own wrapping in a worker's chat, so the job list shows only his words. */
export const BRIEF_SPLIT = /\n\n(?:Earlier in his chat he said|His Assistant last told him|\(From the user,|\(A follow-up from the user|\(His whole message, for context)/

export { titleOf }

/** Headings of the parts of an Assistant role about how it talks to the user. */
const TALK_HEADING = /^(?:#+\s*)?(?:reporting|how to (?:communicate|talk|reply)|communicat\w*|replies|reply style|talking to (?:him|her|them|the user))\b/i
/** Rule lines elsewhere in the role that are about replies or buzzing. */
const TALK_LINE = /\b(?:(?:every|each|any|a|short|final) repl(?:y|ies)|replies to|tl;dr|summary (?:line|sentence)|notif\w*|buzz\w*|\[quiet\]|\[needs you\]|walls? of text|characters or less|chat bubble)\b/i
const HEADING = /^(?:#+\s+\S|[A-Z][A-Za-z ,'&/()-]{2,50}$)/

/**
 * The Assistant role's rules on how it talks to the user (its reporting / communication sections, and rule
 * lines elsewhere about replies and notifications), for whoever writes into the Assistant's chat in its place:
 * a routed worker's reply, the router's status answer. Code routes; the role says how the chat talks.
 */
export function talkRules(role: string, max = 3500): string {
  const body = role.replace(/^---[\s\S]*?\n---\s*\n/, '')
  const out: string[] = []
  let inTalk = false
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (HEADING.test(t) && !t.startsWith('-')) {
      inTalk = TALK_HEADING.test(t)
      continue
    }
    if (!t) continue
    if (inTalk || (t.startsWith('-') && TALK_LINE.test(t))) out.push(t.startsWith('-') ? t : `- ${t}`)
  }
  const kept: string[] = []
  let n = 0
  for (const l of [...new Set(out)]) {
    if (n + l.length > max) break
    kept.push(l)
    n += l.length + 1
  }
  return kept.join('\n')
}

/** A short answer-like message ("Howdy.", "Winter.", "five"): no question, a few words. */
export function shortAnswer(text: string): boolean {
  return !text.includes('?') && text.trim().split(/\s+/).length <= 6
}

/** The jobs waiting on his answer (a fresh ask, or a reply ending in a question while idle). */
export function waitingJobs(jobs: readonly RouterJob[]): RouterJob[] {
  return jobs.filter((j) => !j.busy && asksHim(j) && (j.report?.state === 'needs-decision' || (!j.report && !!questionIn(j.lastReply))))
}

/** A worker's reply that talks about the Assistant as the one it asked or waits on: a note for the Assistant, not him. */
const ABOUT_ASSISTANT = /\b(?:(?<!\b(?:you|he|she|they)\s+)(?:asked|told|messaged|pinged|checked with)|(?:asking|waiting (?:on|for)|wait(?:ing)? for an answer from|(?:a )?question (?:for|to))|(?:until|once|when) (?:i hear back from|i get an answer from))\s+(?:the |my |your )?assistant\b|\bthe assistant'?s (?:answer|reply|go-ahead|decision)\b/i

export function forTheAssistant(reply: string): boolean {
  return ABOUT_ASSISTANT.test(reply)
}

/**
 * Does a worker's reply go into his chat? His own jobs (the router started them on his words): always, he is
 * talking to them. A job the Assistant started: only a failure or block
 * he must know, or an ask marked for him; its questions to the Assistant, progress and waiting lines never
 * (the Assistant gets those as fleet events). `report`: its report made this turn, or null.
 */
export function showsToHim(ownJob: boolean, report: { state: string; text: string } | null, reply = ''): boolean {
  // A note about the Assistant ("I've asked the Assistant…, I'll wait"), from any job, is the Assistant's; a result,
  // failure, block or ask marked for him that comes with it still shows as below.
  const final = !!report && (['done', 'failed', 'blocked'].includes(report.state) || (report.state === 'needs-decision' && isForUser(report.text)))
  if (!final && (forTheAssistant(reply) || (report?.state === 'needs-decision' && handsBack(report.text)))) return false
  if (ownJob) return true
  if (!report) return false
  if (report.state === 'needs-decision') return report.text.startsWith(FOR_USER)
  // Its result reports to the Assistant, which tells him the outcome (all the parts of its split put together).
  return report.state === 'failed' || report.state === 'blocked'
}

/** A request for new work, by its first word ("make it bigger" is a change to a job going: not new). */
const WORK = /^\s*(?:(?:please|now|ok|okay)[,]?\s+)*(?:in\s+\S+[,:]\s+(?:add|update|change|remove|move|rename|run|make|write|build|create|fix)\b|have (?:a|the) worker|get (?:a|the) worker|run|make|write|build|create|convert|turn|draft|set up|setup|fix|research|generate|install|deploy|find|look up|summari[sz]e|translate|design|refactor|migrate|rename|export|scrape|download|compare|analy[sz]e)\b(?!\s+(?:it|them|that|this|those|these|the same|sure)\b)/i

/**
 * A bigger piece of work, the Assistant's to plan (one worker, or parts in parallel plus one to merge them): he asks
 * for parallel work or several workers, names several parts ("two features", "(1) … (2) …"), or asks for an app or
 * a feature ("build X with a, b and c").
 */
const PLANNED = /\b(?:in parallel|at the same time|simultaneously|side by side|split (?:it|this|that|the work)|(?:one|a|a new|its own|their own) worker (?:each|for each|per)|(?:its|their) own (?:worker|branch)|(?:several|multiple|separate|two|three|four|five|\d+) (?:[\w-]+ )?workers|(?:two|three|four|five|six|several|multiple) (?:new |separate |more |small )?(?:features|pages|screens|parts|pieces|modules|components|endpoints|services|apps)|(?:build|make|create|write|start)\s+(?:me\s+|us\s+)?(?:a|an)\s+(?:new\s+)?(?:[\w-]+\s+){0,3}?(?:app|application|website|web ?app|site|feature|service|api|backend|dashboard|game|platform)\b|(?:build|make|create)\b(?:[^.?!]|\.(?=\w))*\bwith\b(?:[^.?!]|\.(?=\w))*,(?:[^.?!]|\.(?=\w))*\band\b)|\(1\)[\s\S]*\(2\)|(?:^|\s)1\)\s[\s\S]*\s2\)\s/i

/** Said to the Assistant itself: "you run the auth login", "also you need to check…", "your…". */
const TO_YOU = /^\s*(?:(?:ok|okay|so|also|and|but|again|well)[,]?\s+)*(?:you|you're|youre|your|yours)\b/i

/**
 * He asks about what this chat (the Assistant) said or did before: "did you give a description of every page last
 * time?", "you said…", "did you get my message?". Only the Assistant knows; never new work, even with a job's topic
 * in it (2026-12-24: "also for a new ui for this limeade did you give…" started a designer). A question only, except
 * "you said / told me" and "what you said", which point back at the Assistant's own words whatever follows.
 */
const ABOUT_CHAT_ASK = /\b(?:did|have|had) you (?:already |ever |actually |just )?(?:give|given|gave|send|sent|tell|told|say|said|show|shown|showed|share|shared|write|written|wrote|describe|described|explain|explained|mention|mentioned|list|listed|include|included|get|got|receive|received|read|see|seen|answer|answered|reply|replied|respond|responded|cover|covered)\b|\blast time\b/i
const ABOUT_CHAT = /\b(?:what|like|as) you (?:said|told me|wrote|sent|gave me|showed me|described|explained|mentioned)\b|\byou (?:said|told me|mentioned)\b|\bdid you get my (?:message|text|note|last)\b/i

/**
 * A question (or a pointer back) about what this chat said or did: the Assistant's to answer. "did you …" counts
 * without a "?" (he often leaves it off); "last time" only in a question ("build it like last time" is work).
 */
export function aboutThisChat(text: string): boolean {
  const t = text.replace(/`[^`]*`/g, ' ')
  if (ABOUT_CHAT.test(t)) return true
  if (!ABOUT_CHAT_ASK.test(t)) return false
  return isQuestion(t) || (/\b(?:did|have|had) you\b/i.test(t) && !WORK.test(t))
}

const LEAD = String.raw`^(?:(?:ok|okay|so|and|also|but|please|just|for now|can you|could you)[,\s]+)*`
const THIS = String.raw`(?:all (?:of )?)?(?:this|these|that|those|it|everything)(?: (?:all|idea|ideas|info|information|link|links|list|plan|message|note|notes))?`
const SAVE = new RegExp(String.raw`${LEAD}(?:keep|save|note|jot|write|park|hold|remember|store)(?: down)? ${THIS}(?: down)? (?:as (?:just )?(?:an? )?(?:information|info|note|notes|reference|idea|ideas)|for (?:later|another day|reference|future reference))\b`, 'i')
const NOT_YET = new RegExp(String.raw`${LEAD}(?:don'?t|do not) (?:start|do|act on|work on|begin) (?:on )?(?:any(?:thing)?(?: (?:of|on|in))? ?)?(?:${THIS} )?(?:yet|for now)\b`, 'i')

/**
 * He says to keep the message itself for later ("hold this as a note for now", "save this for later",
 * "don't start any of this yet"), as its first or last sentence: the Assistant saves it and nothing starts, however
 * much of the rest reads like work (2026-12-24: a plan under such a first line started three workers). Only "this /
 * these / it", never a named thing: "put the logo on the backlog for later, and fix the upload" is the dispatcher's
 * to split.
 */
export function savesForLater(text: string): boolean {
  const said = text.replace(/’/g, "'").split(/(?<=[.!?;])\s+|\n+/).map((t) => t.trim()).filter(Boolean)
  return [said[0], said.at(-1)].some((t) => !!t && (SAVE.test(t) || NOT_YET.test(t)))
}

/** "tell the CSV job to …", "ask contacts whether …": he names the job and hands it the message. */
const TELL = /^\s*(?:tell|ask)\s+(?:the\s+)?(.{2,60}?)(?:\s+(?:job|worker|one))?\s+(?:to|that|whether|if|:)\s+\S/i

/**
 * Assistant-first routing: the Assistant answers by default. A worker gets his message only when he names its job
 * ("for the CSV job: …", "tell contacts to …", "that was for X"), pastes a code it asked for, or (asked separately)
 * clearly answers its open question; a request for small new work starts a new worker (so the Assistant
 * never runs long work in its own turn and stays free to answer); a bigger piece (an app, a feature, several parts) is the
 * Assistant's to plan, so it can split it across workers. Small talk is answered at once. Null: the classifier.
 */
export function routeAssistantFirst(text: string, jobs: readonly RouterJob[], assistantAsked = false): RouteDecision | null {
  const waiting = waitingJobs(jobs)
  // The Assistant's last reply asked him something and no job asked since: this is his answer to it, whatever job
  // titles its words share ("For the printing, no." after "send these from The Printing Pixel's account or yours?").
  // Only "that was for X" and "tell the X job to …" still reach a job.
  if (assistantAsked) {
    const r = ruleRoute(text, jobs)
    if (r?.kind === 'move') return { route: r, reason: 'rule:move' }
    const t = TELL.exec(text)
    const j = t && jobTitled(t[1]!, jobs)
    if (j) return { route: { kind: 'job', chatId: j.chatId }, reason: `rule:named "${t[1]!.trim()}"` }
    return { route: { kind: 'assistant' }, reason: 'rule:answers-assistant' }
  }
  if (SMALL_TALK.test(text) && !waiting.length) return { route: { kind: 'answer' }, reason: 'rule:small-talk' }
  // "Keep this for later": saved by the Assistant, nothing started. (A few words while a job waits on his answer may
  // be that answer, "keep it for later": the model's.)
  if (savesForLater(text) && !(waiting.length && shortAnswer(text))) return { route: { kind: 'assistant' }, reason: 'rule:save-for-later' }
  // "did you give…/last time/you said": about this chat's own past, which only the Assistant has (before the status
  // rule, which reads "did you…" as a jobs question, and before the dispatcher, which split its topic off as new work).
  if (aboutThisChat(text) && !TELL.test(text)) return { route: { kind: 'assistant' }, reason: 'rule:about-chat' }
  if (PASTED.test(text) && !/^\d{1,6}$/.test(text.trim()) && /[a-z]/i.test(text) && /\d/.test(text)) return pastedTo(jobs)
  const r = ruleRoute(text, jobs)
  // "What's running?" is answered at once in the Assistant's chat from the jobs' reports (worded by its role);
  // any other question about the jobs is the Assistant's.
  if (r?.kind === 'status' || r?.kind === 'move') return { route: r, reason: r.kind === 'status' ? 'rule:status' : 'rule:move' }
  const m = TELL.exec(text) ?? NAMED.exec(text) ?? NAMED_JOB.exec(text)
  if (m && jobs.length) {
    const j = jobTitled(m[1]!, jobs)
    if (j) return { route: { kind: 'job', chatId: j.chatId }, reason: `rule:named "${m[1]!.trim()}"` }
  }
  // About Limeade, the router, this chat or the workers, or said to the Assistant itself ("you run the auth login",
  // "you need to fix…"): its own business, whatever the words ask for, since only it knows what he's talking about.
  if (!waiting.length && META.test(text.replace(/`[^`]*`/g, ' ').replace(/\S*[\/\\]\S*/g, ' '))) return { route: { kind: 'assistant' }, reason: 'rule:meta' }
  if (!waiting.length && TO_YOU.test(text)) return { route: { kind: 'assistant' }, reason: 'rule:to-you' }
  // A bigger piece of work (an app, a feature, several parts, parallel workers): the Assistant decides one worker or a
  // parallel split. (While a job waits on his answer, only when it reads as a request for work, not that answer.)
  if (PLANNED.test(text) && !isQuestion(text) && (!waiting.length || WORK.test(text))) return { route: { kind: 'assistant' }, reason: 'rule:planned' }
  // A plain request for work ("Run …", "Write …", "Have a worker …"): a new worker at once, so the Assistant never
  // runs it in its own turn and stays free to answer him. (Changes to a job already going are the Assistant's.)
  // (While a job waits on his answer, only work on files no job has mentioned is surely new, not that answer.)
  if (WORK.test(text) && !isQuestion(text) && (!waiting.length || namesNewFile(text, jobs))) return { route: { kind: 'new', title: titleOf(text) }, reason: 'rule:work' }
  // "Also write a haiku into haiku.md": more work, on files no job has mentioned, is a new job too.
  const more = /^\s*(?:also|and|then|plus)[,]?\s+(.*)$/is.exec(text)?.[1]
  if (more && WORK.test(more) && !isQuestion(more) && namesNewFile(more, jobs)) return { route: { kind: 'new', title: titleOf(text) }, reason: 'rule:more-work' }
  return null
}

/**
 * Did the Assistant's latest reply ask him something (ends with a question, or went to the bell: `asked`) with no
 * job's question shown to him after it and nothing else of his since? `messages`: the Assistant chat, his new
 * message (`text`) last. Router lines and job replies are the hub's (source 'system'); the Assistant's own aren't.
 */
export function assistantAskedLast(messages: readonly Message[], text: string, asked: (messageId: string) => boolean = () => false): boolean {
  let skipped = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user') {
      if (!skipped && m.text.trim() === text.trim()) { skipped = true; continue }
      return false
    }
    if (m.role !== 'assistant') continue
    const asks = endsWithQuestion(m.text) || asked(m.id)
    if (m.source === 'system') { if (asks) return false; continue }
    return asks
  }
  return false
}

/** How long after the Assistant's own reply his next message still counts as part of that conversation. */
export const TALKING_MS = 10 * 60_000

/**
 * Is he talking with the Assistant: is its own reply (a real turn, not a router line or a job's relayed reply)
 * the last thing in his chat before his new message (`text`), from the last `TALKING_MS`? Events don't count.
 */
export function assistantTalkingLast(messages: readonly Pick<Message, 'role' | 'source' | 'text' | 'at'>[], text: string, now: number): boolean {
  let skipped = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'event') continue
    if (m.role === 'user') {
      if (!skipped && m.text.trim() === text.trim()) { skipped = true; continue }
      return false
    }
    if (m.role !== 'assistant') continue
    return m.source !== 'system' && now - (Date.parse(m.at) || 0) <= TALKING_MS
  }
  return false
}

/**
 * A quick question right after the Assistant spoke is a follow-up to that conversation ("a good board feet angle"
 * after talking snowboards): the Assistant answers it with the thread, never the context-free quick answer.
 * Small talk ("thanks") is still answered at once.
 */
export function followUpToAssistant(d: RouteDecision, talking: boolean): RouteDecision {
  if (!talking || d.route.kind !== 'answer' || d.reason === 'rule:small-talk') return d
  return { route: { kind: 'assistant' }, reason: `${d.reason}:follow-up` }
}

/** Assistant-first: does his message answer a waiting job's question, ask for new work, or (anything else) go to the Assistant? */
export function opensAnswerPrompt(text: string, waiting: readonly RouterJob[], roles: readonly string[] = []): { system: string; prompt: string } {
  return {
    system:
      'You decide where the user\'s chat message goes. His Assistant answers by default. Reply with JSON only, one of: ' +
      (waiting.length
        ? '{"job": <n>} only if it clearly answers open question n below: a choice (even one that wasn\'t offered, like a different greeting word or number), a value, a yes or no, an approval, or the information it asked for; '
        : '') +
      `{"new": "<a 2-5 word title>", "role": "<from: ${roles.join('; ') || 'none'}; \"general\" when none fits>"} only if it asks for a new, small, single piece of work to be done (make, write, fix, run, set up, convert, draft, research one thing), not a change to work already going; ` +
        'a bigger piece of work (an app, a feature, several parts, anything to split across workers) is {"assistant": true}, so the Assistant can plan it; ' +
      'otherwise {"assistant": true}: any question (about his jobs, Limeade, this chat, the router, or anything), a remark, a complaint, small talk, a note, a reminder or schedule, or a change or follow-up to a job that is already going.',
    prompt: [...(waiting.length ? ['Open questions from his jobs:', ...waiting.map((j, i) => `${i + 1}. ${j.title}: ${j.report?.state === 'needs-decision' ? j.report.text : questionIn(j.lastReply) ?? ''}`), ''] : []), `His message: ${text}`].join('\n'),
  }
}

/** The classifier's assistant-first answer: a waiting job, a new job, or the Assistant (anything unreadable). */
export function readAssistantFirst(answer: string, text: string, waiting: readonly RouterJob[], roles: readonly string[]): RouteDecision {
  try {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '') as { job?: unknown; new?: unknown; role?: unknown }
    const n = Number(j.job)
    if (n >= 1 && n <= waiting.length) return { route: { kind: 'job', chatId: waiting[n - 1]!.chatId }, reason: 'classifier:answer' }
    if (typeof j.new === 'string' && j.new.trim() && !isQuestion(text)) {
      return { route: { kind: 'new', title: j.new.trim().slice(0, 60) }, reason: 'classifier:new', ...(typeof j.role === 'string' && roles.includes(j.role) ? { role: j.role } : {}) }
    }
  } catch {}
  return { route: { kind: 'assistant' }, reason: 'assistant-first' }
}

/** The second ask for a short answer: which waiting job's question it answers. */
export function answerPrompt(text: string, waiting: readonly RouterJob[]): { system: string; prompt: string } {
  return {
    system: 'The user is answering one of these open questions from his jobs. His answer may be a choice that wasn\'t offered (a different greeting, name, number or date); it still answers the question it fits. Reply with JSON only: {"job": <the number of the question it answers>}, or {"job": 0} only if it fits none of them.',
    prompt: [...waiting.map((j, i) => `${i + 1}. ${j.title}: ${j.report?.state === 'needs-decision' ? j.report.text : questionIn(j.lastReply) ?? ''}`), '', `Answer: ${text}`].join('\n'),
  }
}

/** Does what he told this job already answer its question? Only from his words, never a choice of the router's. */
export function alreadyAnsweredPrompt(question: string, said: readonly string[]): { system: string; prompt: string } {
  return {
    system: 'A worker asked the user a question. Decide only from what the user already told this job whether he has answered it (for example "approve it for me if it has those three columns", "use whatever you think"). Reply with JSON only: {"answered": true, "answer": "<his answer, restated from his own words>"} or {"answered": false}. Never make a choice he didn\'t make; if in doubt, false.',
    prompt: [`Question: ${question}`, '', 'What he told this job:', ...said.map((t) => `- ${t.slice(0, 1500)}`)].join('\n'),
  }
}

/** The answer it gives, or null (not answered, unreadable). */
export function readAlreadyAnswered(answer: string): string | null {
  try {
    const j = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? '') as { answered?: unknown; answer?: unknown }
    return j.answered === true && typeof j.answer === 'string' && j.answer.trim() ? j.answer.trim() : null
  } catch {
    return null
  }
}

/** A path in a reply: ~/…, /home/…, /tmp/… and the like, bare or in backticks, not already a link target. */
const PATH = /(?<![\w:/.])`?((?:~|\/(?:home|Users|tmp|srv|mnt|data|opt)\/[\w.-]+)\/[^\s`'"<>()[\]]*)`?/g

/** The paths a reply mentions (~ expanded), to look up which are folders. */
export function pathsIn(text: string, home: string): string[] {
  return [...text.matchAll(PATH)].filter((m) => !/\]\($/.test(text.slice(0, m.index))).map((m) => expandPath(m[1]!, home))
}

function expandPath(p: string, home: string): string {
  return (p.startsWith('~') ? home + p.slice(1) : p).replace(/[.,:;!?]+$/, '')
}

/**
 * Limeade opens files from a link with the full path, never a bare folder: each file path becomes [name](/full/path)
 * and each folder the links to the files in it (from `folders`: folder path → its files' names).
 */
export function linkPaths(text: string, home: string, folders: ReadonlyMap<string, readonly string[]>): string {
  return text.replace(PATH, (whole, raw: string, at: number) => {
    if (/\]\($/.test(text.slice(0, at))) return whole
    const trail = /[.,:;!?]+$/.exec(raw)?.[0] ?? ''
    const full = expandPath(raw, home).replace(/\/+$/, '')
    const files = folders.get(full) ?? folders.get(`${full}/`)
    if (files) {
      const visible = files.filter((f) => !f.startsWith('.'))
      const shown = visible.slice(0, 8)
      if (!shown.length) return whole
      return shown.map((f) => `[${f}](${full}/${f})`).join(', ') + (visible.length > shown.length ? ` (and ${visible.length - shown.length} more in ${full})` : '') + trail
    }
    const name = full.split('/').pop()!
    return /\.[\w]{1,6}$/.test(name) ? `[${name}](${full})${trail}` : whole
  })
}

/**
 * A worker's fleet event he already saw as its reply in his chat, so it wakes no Assistant turn: a failure or
 * block, a done the hub closes it on (`closes`: that line's marker), or an ask that was his. An Assistant job's
 * ask to the Assistant never showed to him, so it still wakes the Assistant.
 */
export function sawAsReply(e: { kind: string; text: string }, ownJob: boolean, closes: string): boolean {
  if (e.kind !== 'reported') return false
  // A job the Assistant started (often one part of its split) reports to it whatever he saw: it owes the merge,
  // the next step or a new plan.
  if (/^(?:failed|blocked):/.test(e.text)) return ownJob
  if (/^needs-decision:/.test(e.text)) return ownJob || isForUser(e.text.replace(/^needs-decision:\s*/, ''))
  return ownJob && /^done:/.test(e.text) && e.text.includes(closes)
}

/**
 * Worker news only for the Assistant, never shown in his chat: a job the Assistant started asking it a question
 * (an ask not marked for him) or saying it is paused or waiting. Its results, failures and blocks are his.
 */
export function forAssistantOnly(e: { kind: string; text: string }, ownJob: boolean): boolean {
  if (ownJob || e.kind !== 'reported') return false
  if (/^needs-decision:/.test(e.text)) return !isForUser(e.text.replace(/^needs-decision:\s*/, ''))
  return /^(?:paused|working):/.test(e.text)
}
