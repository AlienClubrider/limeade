// A claude CLI that answers with its arguments, the --settings file it was given (if any), what its key
// helper (if any) gives, and which provider and key variables are in its environment (its tools would inherit them).
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })
await new Promise((r) => lines.once('line', r))
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
const settings = at >= 0 ? JSON.parse(readFileSync(args[at + 1], 'utf8')) : null
const helperKey = settings?.apiKeyHelper ? execSync(settings.apiKeyHelper, { encoding: 'utf8' }) : null
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /ANTHROPIC|TOKEN|KEY|AWS|CLAUDE_CODE_USE/.test(k)))
process.stdout.write(JSON.stringify({ type: 'result', session_id: 'fake-sess', result: JSON.stringify({ args, settings, helperKey, env }), is_error: false }) + '\n')
lines.close()
process.stdin.destroy()
