// An example adapter plugin (Limeade agent registry, plugin API 1): a non-ACP agent that is just a command
// line program. Each turn runs `options.command` (default: echo) with the message as its last argument and
// streams what it prints as the reply. It keeps no sessions, so it's handed the conversation so far
// (req.history) and says how much of it there was. Stopping a turn stops the program.
//
// Put this folder in <Limeade config>/agent-adapters/echo-cli/ and add <config>/agents/echo.json:
//   { "id": "echo", "name": "Echo", "transport": "adapter", "adapter": "echo-cli" }
//
// The plugin interface: the default export has apiVersion, name, capabilities (unlisted ones show as unknown),
// create(def, ctx) and test(def, ctx) (the connection test; spends nothing; returns { ok, detail }). ctx.env is
// the definition's env with keys filled in, ctx.dir a private folder. create returns { run(req) }: req.prompt,
// req.history, req.model, req.mode, req.cwd, req.signal (stop when it aborts) and req.onEvent, which takes
// { type: 'text', text }, { type: 'step', step: { tool, text } } and { type: 'approval', request, answer(decision) }.
// req.toolSet is what the turn's role may use ({ builtins: Set of Claude Code names, servers: Map or null for
// every server }): a plugin whose agent has tools offers it only those. run resolves to { text, sessionId }. A plugin must not grant more than req.mode allows, and applies
// def.modes[req.mode] itself. Settings go in the definition's options, never keys; plugins get no MCP servers.
import { spawn } from 'node:child_process'

export default {
  apiVersion: 1,
  name: 'Echo CLI',
  capabilities: { streaming: true, cancel: true, sessions: false, images: false, steering: false, modes: false, restartSafe: false },

  create(def, ctx) {
    const command = def.options?.command ?? 'echo'
    const args = def.options?.args ?? []
    return {
      run(req) {
        return new Promise((resolve) => {
          const child = spawn(command, [...args, `${req.prompt} (history ${req.history.length})`], { cwd: req.cwd, env: ctx.env })
          let text = ''
          child.stdout.on('data', (d) => {
            const s = d.toString()
            text += s
            req.onEvent({ type: 'text', text: s })
          })
          const stop = () => child.kill('SIGTERM')
          req.signal.addEventListener('abort', stop, { once: true })
          child.on('error', (err) => resolve({ text, sessionId: null, error: `${command} didn't start: ${err.message}` }))
          child.on('close', (code) => {
            req.signal.removeEventListener('abort', stop)
            if (req.signal.aborted) return resolve({ text, sessionId: null })
            resolve(code === 0 ? { text: text.trim(), sessionId: null } : { text, sessionId: null, error: `${command} exited ${code}` })
          })
        })
      },
    }
  },

  async test(def, ctx) {
    const command = def.options?.command ?? 'echo'
    return new Promise((resolve) => {
      const child = spawn(command, ['ok'], { env: ctx.env })
      child.on('error', (err) => resolve({ ok: false, detail: `${command} didn't start: ${err.message}` }))
      child.on('close', (code) => resolve(code === 0 ? { ok: true, detail: `${command} runs` } : { ok: false, detail: `${command} exited ${code}` }))
    })
  },
}
