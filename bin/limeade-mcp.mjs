#!/usr/bin/env node
// Limeade's control-plane MCP server as the runtimes start it (stdio): each JSON-RPC line from the runtime goes
// to the hub's POST /mcp with this session's token, and the hub's answer comes back as a line. No state here;
// the hub knows from the token who is calling. Plain JavaScript so it starts fast and needs nothing else.
//   LIMEADE_MCP_TOKEN  this session's token (the hub puts it in the server entry)
//   LIMEADE_HUB        the hub, default http://127.0.0.1:8797

import { createInterface } from 'node:readline'

const hub = (process.env.LIMEADE_HUB || 'http://127.0.0.1:8797').replace(/\/+$/, '')
const token = process.env.LIMEADE_MCP_TOKEN || ''
const out = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`)

async function relay(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  const id = Array.isArray(msg) ? null : (msg?.id ?? null)
  const fail = (message) => {
    // A notification gets no answer, even a failed one.
    if (!Array.isArray(msg) && msg?.id === undefined) return
    out({ jsonrpc: '2.0', id, error: { code: -32603, message } })
  }
  try {
    const r = await fetch(`${hub}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: line,
      signal: AbortSignal.timeout(180_000), // a done may wait on its checks being re-run (120 s)
    })
    if (r.status === 202) return
    const body = await r.json().catch(() => null)
    if (!r.ok) return fail(`Limeade said ${r.status}: ${body?.error ?? 'no reason given'}`)
    if (body) out(body)
  } catch (err) {
    fail(`Limeade isn't answering at ${hub} (${err.message})`)
  }
}

// One at a time, in order: answers come back in the order they were asked.
let chain = Promise.resolve()
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim()) chain = chain.then(() => relay(line))
})
