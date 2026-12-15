# Lean tools (`leanTools`)

Limeade always cuts what it hands a runtime (Limeade's own tools and the MCP servers picked for it) to the turn's role. A role with no `tools:` line restricts nothing: it keeps every MCP server, the picked ones and the runtime's own, as on Claude Code. A runtime's **built-ins**, and the MCP servers in its own config, can only be cut through a switch of its own. The `leanTools` block tells Limeade what that switch is:

```json
"leanTools": {
  "names": { "Bash": ["its_shell_tool"], "Read": ["its_read_tool"], "Write": ["…"], "Edit": ["…"], "Glob": ["…"], "Grep": ["…"], "WebFetch": ["…"], "WebSearch": ["…"], "Skill": ["…"], "Agent": ["its_subagent_tool"] },
  "alwaysOff": ["its todo tool", "…"],
  "switch": { "args": ["--exclude-tools", "{off}"] }
}
```

- `names` maps each tool name a role can list (Claude Code's: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, Skill, Agent) to the runtime's own tool names for that job. Take the names from its docs or its `--help`, and never guess them.
- `alwaysOff` is its built-ins no role uses through Limeade, such as its own todo lists, asking the user (Limeade's `ask` does that) or entering plan mode.
- `switch` is how the runtime takes the list. Use `"gemini-policy"` or `"opencode-config"` (Limeade's presets) or your own `args` and/or `env`, with `{off}` (the built-ins to switch off), `{on}` (the ones to keep) and `{servers}` (the MCP servers the role may use, empty when it may use all) filled in as comma lists. Use only a flag or setting the runtime documents.
- Test it: `runtime_set` `test`, then one short job with a role. If the switch is wrong the agent may fail to start, so check its first reply.

**A runtime with no such switch** still can't use tools outside the role. Limeade runs it in the agent mode mapped to `ask` and answers each permission request itself: it refuses a call outside the role and approves one inside it when the mode the user picked wouldn't have asked. That needs a `modes.ask` mapping, so make sure it has one. Tell the user plainly what this **can't** do: the agent's prompt still lists every one of its tools, so no context is saved, and Limeade can't name the MCP servers in the agent's own config, so it can't cut those. A call the agent never asks permission for is caught only after it has run, when Limeade stops the turn.

A plugin agent gets the role's tools as `req.toolSet` (`builtins`, a Set of Claude Code names, and `servers`, a Map, or null for every server) and trims itself.

