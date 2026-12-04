// A turn's steps as one-line rows: the command as it ran (secrets masked), anything else by its name and target.
'use strict'
;(function () {
  /** Values that look like secrets in a command line, masked before it shows. */
  function maskSecrets(cmd) {
    return cmd
      .replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASS|PWD|AUTH)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=•••')
      .replace(/(--?(?:token|password|passwd|pass|secret|api-key|apikey|key|auth)[= ])("[^"]*"|'[^']*'|\S+)/gi, '$1•••')
      .replace(/(\b(?:Bearer|Basic|token)\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1•••')
      .replace(/(:\/\/[^\s:@\/]+:)[^\s@\/]+@/g, '$1•••@')
      .replace(/([?&](?:access_token|token|key|api_key|apikey|secret|password|sig|signature)=)[^&\s'"]+/gi, '$1•••')
      .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr]|glpat|AKIA)[-_A-Za-z0-9]{12,}/g, '•••')
      // Long runs of letters and digits mixed, like a key; paths and words keep their slashes and dots.
      .replace(/(?<![\w\/.-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}(?![\w\/.-])/g, '•••')
  }

  /**
   * A step as one line: a command as it ran (masked), anything else by its name and target. `kind` picks
   * its icon; `full` is what tapping the row shows whole.
   */
  function line(s, done) {
    const t = s.text || ''
    const file = t.split('/').filter(Boolean).at(-1) || t
    const verb = (past, now) => (done ? past : now)
    const worker = /\bagent-session\s+\S+\s+(?:"([^"]+)"|'([^']+)'|(\S+))|\bfleet start\b.*?(?:"([^"]+)"|'([^']+)')/.exec(t)
    if (s.tool === 'Bash' && worker) {
      const name = worker.slice(1).find(Boolean)
      return { kind: 'worker', text: `${verb('Started', 'Starting')} worker${name ? ` ${name}` : ''}`, full: maskSecrets(t) }
    }
    if (s.tool === 'Bash' && /\bagent-session-forget\b|\bfleet stop\b/.test(t)) return { kind: 'worker', text: verb('Stopped a worker', 'Stopping a worker'), full: maskSecrets(t) }
    if (s.tool === 'Bash' && t) return { kind: 'cmd', text: maskSecrets(t), mono: true }
    const mcp = /^(.+?) · (.+)$/.exec(s.tool)
    if (mcp) return { kind: 'other', text: `${verb('Used', 'Using')} ${mcp[1]} ${mcp[2].replace(/_/g, ' ')}` }
    switch (s.tool) {
      case 'Read': return { kind: 'read', text: `${verb('Read', 'Reading')} ${file}`, full: t }
      case 'Edit': case 'Write': case 'NotebookEdit': return { kind: 'edit', text: `${verb('Edited', 'Editing')} ${file}`, full: t }
      case 'Grep': return { kind: 'search', text: `${verb('Searched for', 'Searching for')} ${t}`, full: t }
      case 'Glob': return { kind: 'search', text: `${verb('Listed', 'Listing')} ${t}`, full: t }
      case 'WebFetch': { try { return { kind: 'web', text: `${verb('Read', 'Reading')} ${new URL(t).host}`, full: maskSecrets(t) } } catch { break } }
      case 'WebSearch': return { kind: 'web', text: `${verb('Searched the web for', 'Searching the web for')} ${t}` }
    }
    return { kind: 'other', text: s.label || s.tool, full: t }
  }

  /**
   * The collapsed row's short form of a step line: about 15 characters of a command (it's monospace) or
   * 24 of anything else, cut with "…". Takes line()'s text, so secrets are masked before the cut.
   */
  function short(l) {
    const max = l.mono ? 15 : 24
    return l.text.length > max ? `${l.text.slice(0, max - 1).trimEnd()}…` : l.text
  }

  /** "9 commands · 1 edit · 2 reads": what the steps were, small under the sheet's title. */
  function counts(steps) {
    const n = { cmd: 0, read: 0, edit: 0, search: 0, worker: 0, web: 0, other: 0 }
    for (const s of steps) n[line(s, true).kind]++
    const say = (k, one, many) => n[k] && `${n[k]} ${n[k] === 1 ? one : many}`
    return [say('cmd', 'command', 'commands'), say('worker', 'worker', 'workers'), say('edit', 'edit', 'edits'), say('read', 'read', 'reads'),
      say('search', 'search', 'searches'), say('web', 'web page', 'web pages'), say('other', 'other', 'others')].filter(Boolean).join(' · ')
  }

  const api = { line, short, counts, maskSecrets }
  if (typeof window !== 'undefined') window.stepLine = api
  if (typeof module !== 'undefined') module.exports = api
})()
