// Insights traces, the pure parts: how long things took in words, the time split under a trace, which spans
// show as timeline rows (runs of the same kind grouped), the time axis, and the list's query. No DOM here.
'use strict'
;(function () {
  /** "0.5s", "40s", "1.6m", "1h 12m": short, for timeline rows and axis ticks. */
  function short(ms) {
    if (ms == null || !isFinite(ms)) return ''
    const s = ms / 1000
    if (s < 10) return `${s.toFixed(1)}s`
    if (s < 90) return `${Math.round(s)}s`
    const m = s / 60
    if (m < 60) return `${m.toFixed(1)}m`
    return `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`
  }

  /** "48 s", "21.7 min", "1 h 12 m": for sentences. */
  function long(ms) {
    if (ms == null || !isFinite(ms)) return ''
    const s = ms / 1000
    if (s < 10) return `${s.toFixed(1)} s`
    if (s < 90) return `${Math.round(s)} s`
    const m = s / 60
    if (m < 60) return `${m.toFixed(1)} min`
    return `${Math.floor(m / 60)} h ${Math.round(m % 60)} m`
  }

  /** "950", "1.4k", "82k", "1M", "1.2M". */
  function tokens(n) {
    if (n == null) return ''
    if (n < 1000) return String(n)
    if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
    if (n < 1_000_000) return `${Math.round(n / 1000)}k`
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }

  /** How long a trace or span has been going: to its end, or to `now` while it runs. */
  const length = (x, now) => Math.max(0, (x.end ?? now) - x.start)

  /**
   * Where a trace's time went, as parts of a bar that add up to at most 1: model, tools, waiting on you,
   * other waiting. What's left is time no span accounts for (the bar's track shows through).
   */
  function split(t, now) {
    const total = length(t, now)
    if (!total) return []
    const parts = [
      ['model', t.modelMs || 0],
      ['tool', t.toolMs || 0],
      ['you', t.waitYouMs || 0],
      ['wait', Math.max(0, (t.waitMs || 0) - (t.waitYouMs || 0))],
    ]
    let left = 1
    const out = []
    for (const [part, ms] of parts) {
      const f = Math.min(left, ms / total)
      if (f > 0.004) { out.push({ part, f }); left -= f }
    }
    return out
  }

  /** The tool categories a timeline row is coloured by (anything else is a plain tool). */
  const CATEGORY_WORD = {
    read: 'reads', edit: 'edits', test: 'tests', build: 'builds', screenshot: 'screenshots', server: 'servers', ci: 'CI',
    publish: 'publishing', search: 'searches', web: 'web pages', delegate: 'workers', mcp: 'MCP calls', other: 'tools',
  }

  /** What colours a row: its op first (spawn, wait, handoff), then its kind; tools by category. */
  function tone(s) {
    if (s.op === 'wait') return s.waitingOn === 'you' ? 'you' : 'wait'
    if (s.op === 'spawn' || s.op === 'handoff' || s.kind === 'AGENT') return 'agent'
    if (s.op === 'skill') return 'skill'
    if (s.kind === 'LLM') return 'model'
    if (s.kind === 'TOOL') return ['server', 'build', 'ci'].includes(s.category) ? 'server' : s.category === 'screenshot' ? 'shot' : 'tool'
    return 'chain'
  }

  /** Two neighbours are one run when they're the same kind of thing: same op, and for tools the same category. */
  const sameRun = (a, b) => a.op === b.op && a.kind === b.kind && (a.kind !== 'TOOL' || a.op === 'skill' || (a.category || 'other') === (b.category || 'other')) &&
    a.status !== 'error' && b.status !== 'error' && a.op !== 'turn' && a.op !== 'spawn' && a.op !== 'handoff'

  // ---- Row names: who did it and what, in plain words, from what the spans already hold ----

  const base = (p) => String(p).replace(/[\/]+$/, '').split('/').pop() || String(p)
  const cut = (x, n) => (x.length > n ? `${x.slice(0, n - 1).trimEnd()}…` : x)
  /** Programs whose next word is what they do ("git commit", "npm test"). */
  const SUBCOMMANDS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'gh', 'docker', 'systemctl', 'journalctl', 'fleet', 'limeade', 'eas', 'expo', 'kubectl',
    'cargo', 'go', 'pip', 'pip3', 'brew', 'apt', 'apt-get', 'tailscale', 'make', 'gitleaks', 'ollama', 'railway', 'wrangler'])
  /** Words before the real program that say nothing ("sudo", "timeout 30"). */
  const WRAPPERS = /^(?:sudo(?:\s+-\S+)*|timeout\s+\S+|env|nice|time|nohup|exec|command)\s+/
  const SETUP = /^(?:cd|export|set|source|\.|unset|local|shopt|trap|umask|true|:)(?:\s|$)|^[A-Za-z_][A-Za-z0-9_]*=\S*$/

  /** A command's words, quotes kept together and stripped. */
  const words = (part) => (part.match(/'[^']*'|"(?:\\.|[^"\\])*"|\S+/g) || []).map((w) => w.replace(/^(['"])([\s\S]*)\1$/, '$2').replace(/\\(.)/g, '$1'))

  /** The argument worth showing: a URL's last part ("…/terms") or a file's name. */
  function keyArg(args) {
    const plain = args.filter((a) => a && !a.startsWith('-') && !/^\d*[<>|&]/.test(a) && a !== '/dev/null')
    const url = plain.find((a) => /^https?:\/\//.test(a))
    if (url) {
      const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '').replace(/\/+$/, '')
      const last = path.split('/').pop()
      return last ? `…/${cut(last, 24)}` : url.replace(/^https?:\/\//, '').split('/')[0]
    }
    const file = [...plain].reverse().find((a) => /[/.]/.test(a) && !/^[\d.,]+p?$/.test(a) && !/^s\//.test(a) && !/[*?{}\[\]$`\s()'"=;,]/.test(a))
    return file ? cut(base(file), 28) : null
  }

  /** One simple command: "git commit", "curl …/terms", "sed app.ts", "node script.mjs". */
  function simpleCommand(part) {
    let w = part.replace(/^\s*(?:\(|\{|!)\s*/, '')
    // "out=$(git log …)": the command inside.
    const sub = /^[A-Za-z_][A-Za-z0-9_]*=["']?\$\((.+?)\)?["']?$/.exec(w)
    if (sub) w = sub[1]
    while (WRAPPERS.test(w)) w = w.replace(WRAPPERS, '')
    const ws = words(w)
    while (ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[0])) ws.shift()
    if (!ws.length) return null
    const prog = base(ws[0])
    if (!prog || /^[^\w.~]/.test(prog)) return null
    const rest = ws.slice(1)
    if (['grep', 'rg', 'ag', 'egrep'].includes(prog)) {
      const pat = rest.filter((a, i) => !a.startsWith('-') && !(i > 0 && /^-[efm]$/.test(rest[i - 1])))[0]
      const clean = pat && pat.replace(/^["']+|["']+$/g, '')
      return clean ? `${prog} “${cut(clean, 20)}”` : prog
    }
    if (SUBCOMMANDS.has(prog)) {
      const flagsOff = rest.filter((a, i) => !(a.startsWith('-') || (i > 0 && /^-[Cc]$/.test(rest[i - 1]))))
      const sub = flagsOff[0] && /^[a-z][\w:.-]*$/.test(flagsOff[0]) ? flagsOff[0] : null
      // "npm run check": the script is what matters.
      const third = sub === 'run' && flagsOff[1] && /^[\w:.-]+$/.test(flagsOff[1]) ? ` ${flagsOff[1]}` : ''
      return `${prog}${sub ? ` ${sub}${third}` : ''}`
    }
    const arg = keyArg(rest)
    return arg ? `${prog} ${arg}` : prog
  }

  /**
   * A shell command in a few words: its first real command and its key argument, skipping `cd`, variables
   * and other set-up. "cd x && git commit -m …" → "git commit"; "for d in a b; do curl …; done" → "for loop: curl".
   */
  function commandSummary(cmd) {
    if (!cmd) return null
    const text = String(cmd).replace(/<<-?\s*['"]?\w+['"]?[\s\S]*$/, '').trim()
    const parts = text.split(/\s*(?:&&|\|\||;|\n|\|(?!\|))\s*/).map((p) => p.trim()).filter(Boolean)
    let loop = null
    for (const p of parts) {
      const kw = /^(for|while|until)\b/.exec(p)
      if (kw) { loop = kw[1]; continue }
      if (SETUP.test(p) || /^(?:then|else|fi|do|done|esac|\{|\})$/.test(p)) continue
      const one = simpleCommand(p.replace(/^(?:if|then|else|elif|while|until|do)\s+/, ''))
      if (!one) continue
      if (loop) return `${loop} loop: ${one.split(' ')[0]}`
      return cut(one, 40)
    }
    return loop ? `${loop} loop` : null
  }

  const FILE_VERB = { Read: 'Read', Edit: 'Edit', MultiEdit: 'Edit', Write: 'Write', NotebookEdit: 'Edit', NotebookRead: 'Read' }

  /** A tool row's words: "git commit", "Edit Terms.tsx", "Search “stepFor”", "Skill impeccable". Null: keep its name. */
  function toolName(s) {
    if (s.op === 'skill') return `Skill ${s.skill || s.name}`
    const tool = s.tool || ''
    const d = s.detail || null
    if (/^mcp__/.test(tool)) return `MCP ${s.name}`
    if (tool === 'Bash' || tool === 'bash' || tool === 'shell') return (d && commandSummary(d)) || null
    if (FILE_VERB[tool]) return d ? `${FILE_VERB[tool]} ${cut(base(d.split(/\s/)[0]), 32)}` : null
    if (tool === 'Grep' || tool === 'Glob') return d ? `Search “${cut(d, 28)}”` : null
    if (tool === 'WebFetch') return d ? `Fetch ${keyArg([d]) || cut(d, 30)}` : null
    if (tool === 'WebSearch') return d ? `Web search “${cut(d, 28)}”` : null
    if (tool === 'Agent' || tool === 'Task') return `Subagent${s.attrs?.subagent ? ` ${s.attrs.subagent}` : ''}${d ? `: ${cut(d, 30)}` : ''}`
    return null
  }

  /** What a tool row says after "decided to": "run git commit", "edit Terms.tsx", "use the impeccable skill". */
  function intent(s, name) {
    if (s.op === 'skill') return `use the ${s.skill || s.name} skill`
    if (/^mcp__/.test(s.tool || '')) return `use ${s.name}`
    const verb = { Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'write', NotebookEdit: 'edit' }[s.tool]
    if (verb) return name !== s.name ? `${verb} ${name.replace(/^\S+\s/, '')}` : `${verb} a file`
    if (s.tool === 'Grep' || s.tool === 'Glob') return 'search the code'
    if (s.tool === 'WebFetch' || s.tool === 'WebSearch') return 'look on the web'
    if (s.tool === 'Agent' || s.tool === 'Task') return 'hand work to a subagent'
    return `run ${/^(?:for|while|until) loop/.test(name) ? 'a ' : ''}${name}`
  }

  /** "developer" → "Developer"; none → the trace's own kind of doer. */
  function who(trace) {
    const r = trace && trace.role
    if (r && r !== 'assistant') return r.charAt(0).toUpperCase() + r.slice(1)
    if (trace && trace.kind === 'turn') return trace.startedBy === 'monitor' ? 'Monitor' : 'Assistant'
    return r === 'assistant' ? 'Assistant' : 'Worker'
  }

  /**
   * Each span's row name: who did it and what. The Assistant's part of a spawn is the Assistant's; the rest
   * is the worker's, by its role (its model calls and tools sit under "Developer's job", which says who). Model calls say the tool they chose next, or their first words. Spans
   * without what's needed keep the name they were written with, so old traces still read as before.
   * Returns Map spanId → name.
   */
  function names(trace, spans) {
    const out = new Map()
    const me = who(trace)
    const byParent = new Map()
    for (const s of spans) {
      const k = s.parentId ?? null
      if (!byParent.has(k)) byParent.set(k, [])
      byParent.get(k).push(s)
    }
    for (const list of byParent.values()) list.sort((a, b) => a.start - b.start)
    const turns = spans.filter((s) => s.op === 'turn' && s.name === 'Turn' && (trace.kind !== 'job' || s.parentId === 'job')).sort((a, b) => a.start - b.start)
    const tools = new Map()
    for (const s of spans) if (s.kind === 'TOOL') tools.set(s.spanId, toolName(s))
    for (const s of spans) {
      const inSpawn = s.parentId === 'spawn' || (s.spanId || '').startsWith('spawn/')
      let n = null
      // Only the names the collectors write are replaced; any other name is kept as it is.
      if (s.op === 'spawn' && s.name === 'Spawn') n = `Assistant starts ${me === 'Worker' ? 'a worker' : `the ${me}`}`
      else if (inSpawn && s.kind === 'LLM' && s.name === 'Brief') n = 'Assistant: wrote the brief'
      else if (inSpawn && s.kind === 'TOOL' && /fleet start|agent-session/.test(s.tool || s.name)) n = 'Assistant: started the worker'
      else if (inSpawn && s.name === 'Engine up') n = `${me} starting`
      else if (inSpawn && s.name === 'First words') n = `${me}'s first reply`
      else if (s.op === 'turn' && s.name === 'Turn') {
        const i = turns.indexOf(s)
        n = trace.kind === 'job' ? `${me}'s job${i > 0 ? ` (part ${i + 1})` : ''}` : `${me}'s turn`
      } else if (s.op === 'handoff' && s.report) n = `${me} reported ${s.report}`
      else if (s.kind === 'TOOL') n = tools.get(s.spanId) || null
      else if (s.kind === 'LLM' && s.op === 'llm' && s.name === 'Model call') {
        const sibs = byParent.get(s.parentId ?? null) || []
        const next = sibs[sibs.indexOf(s) + 1]
        const says = s.attrs && typeof s.attrs.says === 'string' && s.attrs.says.trim() ? s.attrs.says.trim() : null
        // Under its turn's row ("Developer's job"), which already says who.
        if (next && next.kind === 'TOOL' && next.start >= (s.end ?? s.start) - 1) n = `Decided to ${intent(next, tools.get(next.spanId) || next.name)}`
        else if (says) n = `“${says}”`
        else if (s.ref) n = 'Wrote the reply'
      }
      out.set(s.spanId, n || s.name)
    }
    return out
  }

  /**
   * The timeline's rows. A worker job's root is the page itself, so its children are the top rows; an
   * Assistant turn's root is a row. Each top row is followed by its children, one level in, with runs of
   * the same kind side by side grouped into one row ("npm check ×2", "reads ×14"). Deeper spans aren't rows.
   * Rows: { depth, spans (one, or the run), name, start, end, tone, kind, children (of a single span) }.
   */
  function rows(trace, spans) {
    const named = names(trace, spans)
    spans = spans.map((s) => ({ ...s, name: named.get(s.spanId) || s.name }))
    const kids = new Map()
    for (const s of spans) {
      const k = s.parentId ?? null
      if (!kids.has(k)) kids.set(k, [])
      kids.get(k).push(s)
    }
    for (const list of kids.values()) list.sort((a, b) => a.start - b.start)
    const roots = kids.get(null) || []
    // Spans whose parent isn't in the trace (written out of order) count as roots too.
    const known = new Set(spans.map((s) => s.spanId))
    for (const s of spans) if (s.parentId != null && !known.has(s.parentId)) roots.push(s)
    roots.sort((a, b) => a.start - b.start)
    let top = []
    for (const r of roots) {
      if (r.op === 'job' && trace.kind === 'job') top.push(...(kids.get(r.spanId) || []))
      else top.push(r)
    }
    top = top.sort((a, b) => a.start - b.start)
    const out = []
    // Same name side by side: one row ("npm check ×2"). Tools of one category: one row only when there are
    // three or more ("reads ×14"); two model calls or steps with their own names stay their own rows.
    const run = (list, depth) => {
      for (let i = 0; i < list.length;) {
        let j = i + 1
        while (j < list.length && sameRun(list[i], list[j])) j++
        const group = list.slice(i, j)
        const tools = group[0].kind === 'TOOL' && group[0].op !== 'skill'
        if (group.length >= 3 && tools) out.push(row(group, depth, kids))
        else {
          for (let a = 0; a < group.length;) {
            let b = a + 1
            while (b < group.length && group[b].name === group[a].name) b++
            out.push(row(group.slice(a, b), depth, kids))
            a = b
          }
        }
        i = j
      }
    }
    for (const t of top) {
      out.push(row([t], 0, kids))
      run(kids.get(t.spanId) || [], 1)
    }
    return out
  }

  function row(group, depth, kids) {
    const first = group[0]
    const n = group.length
    const end = group.some((s) => s.end == null) ? null : Math.max(...group.map((s) => s.end))
    const names = new Set(group.map((s) => s.name))
    const name = n === 1 ? first.name
      : names.size === 1 ? `${first.name} ×${n}`
      : first.kind === 'TOOL' && first.op !== 'skill' ? `${CATEGORY_WORD[first.category || 'other'] || 'tools'} ×${n}`
      : first.op === 'skill' ? `skills ×${n}`
      : first.kind === 'LLM' ? `model calls ×${n}` : `${first.name} ×${n}`
    return {
      depth, spans: group, name, start: first.start, end,
      // A run's own time is its calls' time added up, not first start to last end.
      ms: (now) => group.reduce((sum, s) => sum + length(s, now), 0),
      tone: tone(first), kind: first.kind, op: first.op,
      failed: group.some((s) => s.status === 'error'),
      children: n === 1 ? (kids.get(first.spanId) || []) : [],
    }
  }

  const NICE = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000)
  /** Axis ticks for a span of `total` ms: about four, at round steps, from 0. */
  function ticks(total) {
    if (!(total > 0)) return [0]
    const step = NICE.find((s) => total / s <= 4) || NICE[NICE.length - 1]
    const out = []
    for (let t = 0; t < total; t += step) out.push(t)
    return out
  }
  /** A tick's label: "0", "10s", "5m", "2h". */
  const tickLabel = (ms) => (ms === 0 ? '0' : ms < 60_000 ? `${ms / 1000}s` : ms < 3_600_000 ? `${ms / 60_000}m` : `${ms / 3_600_000}h`)

  /**
   * Where a span's time went, from its children: model calls together ("model"), everything else by its own
   * name, in the order they first came. [{ label, tone, ms }].
   */
  function wentWhere(children, now) {
    const by = new Map()
    for (const c of children) {
      const key = c.kind === 'LLM' ? 'model' : c.name
      const cur = by.get(key) || { label: key, tone: tone(c), ms: 0 }
      cur.ms += length(c, now)
      by.set(key, cur)
    }
    return [...by.values()].filter((x) => x.ms > 0)
  }

  /** "When" choices for the list: since (and until) as the API takes them. */
  function when(choice, now, from, to) {
    if (choice === 'today') { const d = new Date(now); d.setHours(0, 0, 0, 0); return { since: d.toISOString() } }
    if (choice === '30d') return { since: '30d' }
    if (choice === 'dates' && from) {
      const a = new Date(`${from}T00:00:00`)
      const b = to ? new Date(`${to}T00:00:00`) : null
      if (b) b.setDate(b.getDate() + 1)
      return { since: a.toISOString(), ...(b ? { until: b.toISOString() } : {}) }
    }
    return { since: '7d' }
  }

  /** The list's query string from its filters (server-side ones only; Slow and Monitors are applied after). */
  function listQuery(f, now) {
    const q = new URLSearchParams()
    if (f.show === 'job') q.set('kind', 'job')
    if (f.show === 'turn' || f.show === 'monitor') q.set('kind', 'turn')
    for (const k of ['role', 'model', 'engine', 'project', 'skill']) if (f[k]) q.set(k, f[k])
    if (f.failed) q.set('status', 'error')
    const w = when(f.when, now, f.from, f.to)
    q.set('since', w.since)
    if (w.until) q.set('until', w.until)
    if (f.q && f.q.trim()) q.set('q', f.q.trim())
    if (f.before) q.set('before', f.before)
    q.set('limit', String(f.limit || 50))
    return q.toString()
  }

  /** The filters only the app can apply: started by a monitor; slow (as long as or longer than `slowMs`). */
  function keep(t, f, now, slowMs) {
    if (f.show === 'monitor' && t.startedBy !== 'monitor') return false
    if (f.show === 'turn' && t.startedBy === 'monitor') return false
    if (f.slow && slowMs != null && length(t, now) < slowMs) return false
    return true
  }

  /** The 90th percentile of the traces' lengths: what "Slow (top 10%)" keeps. */
  function slowCut(traces, now) {
    const ms = traces.map((t) => length(t, now)).sort((a, b) => a - b)
    if (!ms.length) return null
    return ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.9))]
  }

  /** Context at the turn's start and end ("189k → 197k"), from its model calls in order; null when none say. */
  function contextMove(spans) {
    const used = spans.filter((s) => s.kind === 'LLM' && s.contextUsed != null).sort((a, b) => a.start - b.start).map((s) => s.contextUsed)
    if (!used.length) return null
    return used.length === 1 ? tokens(used[0]) : `${tokens(used[0])} → ${tokens(used[used.length - 1])}`
  }

  const api = { names, commandSummary, short, long, tokens, length, split, tone, rows, ticks, tickLabel, wentWhere, when, listQuery, keep, slowCut, contextMove }
  if (typeof window !== 'undefined') window.traceView = api
  if (typeof module !== 'undefined') module.exports = api
})()
