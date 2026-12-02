#!/usr/bin/env node
// A stand-in stdio MCP server: answers initialize, saying whether $MCP_TOKEN reached it (never its value).
// FAKE_MCP_REFUSE=1: answers initialize with an error instead.
import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method !== 'initialize') return
  const reply = process.env.FAKE_MCP_REFUSE === '1'
    ? { error: { code: -32600, message: 'not today' } }
    : { result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: `fake-mcp token=${process.env.MCP_TOKEN ? 'yes' : 'no'}`, version: '1' } } }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply }) + '\n')
})
