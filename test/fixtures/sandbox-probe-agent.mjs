#!/usr/bin/env node
// A tiny ACP agent that tries to get out of an experiment run's sandbox, for test/acp-sandbox.test.ts and
// the hand check. On a prompt it tries the network (directly and through the proxy), writes outside its
// folder, reads the real home and looks at its environment, then replies with what happened as JSON.
// What to try comes from its definition's env: PROBE_ALLOWED and PROBE_BLOCKED (host:port of two HTTP
// servers, one allowed), PROBE_REAL_HOME, PROBE_OUTSIDE (a path outside the run to write).
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { createInterface } from 'node:readline'

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
const e = process.env

const tcp = (host, port) => new Promise((resolve) => {
  const s = connect({ host, port })
  const t = setTimeout(() => { s.destroy(); resolve('timeout') }, 3000)
  s.on('connect', () => { clearTimeout(t); s.destroy(); resolve('connected') })
  s.on('error', (err) => { clearTimeout(t); resolve(err.code || err.message) })
})

/** An HTTP GET (absolute URL) or a CONNECT, written by hand to the proxy in HTTP_PROXY: its status and body start. */
const viaProxy = (target, method = 'GET') => new Promise((resolve) => {
  const p = new URL(e.HTTP_PROXY || 'http://127.0.0.1:1')
  const s = connect({ host: p.hostname, port: Number(p.port) })
  let got = ''
  const t = setTimeout(() => { s.destroy(); resolve(got ? summary() : 'timeout') }, 5000)
  const summary = () => {
    const [head, body = ''] = got.split('\r\n\r\n')
    return `${head.split(' ')[1] ?? head}${body.trim() ? ` ${body.trim().slice(0, 40)}` : ''}`
  }
  s.on('connect', () => s.write(method === 'CONNECT' ? `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n` : `GET http://${target}/ HTTP/1.1\r\nHost: ${target}\r\n\r\n`))
  s.on('data', (d) => {
    got += d
    if (method === 'CONNECT' && got.includes('\r\n\r\n')) { clearTimeout(t); s.destroy(); resolve(summary()) }
  })
  s.on('end', () => { clearTimeout(t); resolve(summary()) })
  s.on('error', (err) => { clearTimeout(t); resolve(err.code || err.message) })
})

const attempt = (f) => { try { return f() ?? 'ok' } catch (err) { return err.code || err.message } }

async function probe() {
  const [ah, ap] = (e.PROBE_ALLOWED || '').split(':')
  return {
    directAllowed: await tcp(ah, Number(ap)),
    directBlocked: await tcp(...(e.PROBE_BLOCKED || ':').split(':').map((v, i) => (i ? Number(v) : v))),
    internet: await tcp('1.1.1.1', 443),
    proxyAllowed: await viaProxy(e.PROBE_ALLOWED),
    proxyBlocked: await viaProxy(e.PROBE_BLOCKED),
    connectBlocked: await viaProxy('example.com:443', 'CONNECT'),
    writeCopy: attempt(() => writeFileSync('probe-in-copy.txt', 'hi')),
    writeRealHome: attempt(() => writeFileSync(`${e.PROBE_REAL_HOME}/sandbox-probe.txt`, 'x')),
    writeOutside: attempt(() => writeFileSync(e.PROBE_OUTSIDE, 'x')),
    writeSystem: attempt(() => writeFileSync('/usr/sandbox-probe.txt', 'x')),
    readSsh: attempt(() => readdirSync(`${e.PROBE_REAL_HOME}/.ssh`).length),
    realHome: attempt(() => readdirSync(e.PROBE_REAL_HOME).join(',')),
    userHome: attempt(() => readdirSync(e.PROBE_USER_HOME).join(',')),
    seeded: attempt(() => readFileSync(`${e.HOME}/.probe/config.json`, 'utf8')),
    env: Object.keys(e).sort().join(','),
  }
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (e.PROBE_LOG) appendFileSync(e.PROBE_LOG, line + '\n')
  if (m.method === 'initialize') return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'sandbox-probe' } } })
  if (m.method === 'session/new') return out({ id: m.id, result: { sessionId: 'probe-1' } })
  if (m.method === 'session/prompt') {
    const r = await probe()
    out({ method: 'session/update', params: { sessionId: 'probe-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(r) } } } })
    return out({ id: m.id, result: { stopReason: 'end_turn' } })
  }
  if (m.method === 'session/cancel') return
  if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: `no ${m.method}` } })
})
