# Steering

By default a message the user sends while an added agent is working waits and runs as the next turn. Some agents can take it into the running turn through an ACP extension. Only set this up from evidence: the agent's docs (or the user) must name its steering extension. Never guess one.

1. **The standard extension** (the one Limeade's own Claude and Codex adapters speak: the method `_session/steering`, advertised as `_meta.steering.supported` in `initialize`): add `"capabilities": { "steering": true }`.
2. **Anything else**: write a `steering` block from its docs:
   ```json
   "steering": {
     "initializeMeta": { "<what the client sends in initialize _meta, if its docs ask>": {} },
     "require": [ { "path": "_meta.<where it advertises it>", "equals": true }, { "path": "_meta.<version path>", "min": 1, "max": 2 } ],
     "enable": { "method": "<opt-in method, if any>", "params": { "sessionId": "$session" }, "require": [ { "path": "<in its answer>", "equals": true } ] },
     "turnState": { "method": "<turn query, if any>", "params": { "sessionId": "$session" }, "require": [ { "path": "state", "equals": "running" } ], "turnId": "turnId" },
     "request": { "method": "<its steer method>", "params": { "sessionId": "$session", "prompt": "$prompt", "inputId": "$input" } },
     "response": { "state": "<path to its word in the answer>", "inputId": "<path to its own id, if any>", "map": { "<word>": "delivered", "<word>": "queued", "<word>": "rejected" } },
     "updates": { "method": "<its notification>", "inputId": "<path>", "turnId": "<path, optional>", "state": "<path>", "map": { "<word>": "delivered", "<word>": "returned" } }
   }
   ```
   Leave out `initializeMeta`, `enable`, `turnState` and `updates` when its docs don't have them. States: `delivered` (in the turn), `accepted`/`queued` (received, not final: needs `updates`), `rejected`/`returned` (Limeade keeps it and runs it next). Placeholders, as whole values only: `$session`, `$prompt`, `$input` (Limeade's id for the message), `$turn` (from `turnState.turnId`). No keys anywhere in it.

   **Connection-scoped extensions** (a namespaced key such as `com.example.engine/steering`, a connection id from `initialize`, several input ids per notice, input the agent keeps past the turn):
   - Paths: a value starting with `/` is a JSON Pointer, so keys with dots or slashes work: `"/agentCapabilities/_meta/com.example.engine~1steering/version"` (`~1` is a `/`, `~0` a `~`).
   - `clientCapabilitiesMeta`: merged into initialize's `clientCapabilities._meta` (where such extensions take the opt-in); `initializeMeta` is the top-level `_meta`.
   - `connection`: path in the initialize answer to this connection's id; use it as `$connection`. `$request` is a fresh id per request; `$agentInput` the agent's id for a message (from `response.inputId`), sent back in the JSON type the agent gave it (a number stays a number).
   - `response.turnId`: path to the turn it took it into. `updates.inputIds`: a path to a list of ids (instead of `inputId`); `updates.when`: conditions that pick its notices out of a shared method such as `session/update` (paths into `params`). Update maps may use any state.
   - Two more states: `carried` (the agent keeps it for its next turn; needs `turnState.waiting`: `{"list": "<path to the list it keeps>", "inputId": "<path to each one's id>"}`) and `deferred` (it won't deliver it and holds it until returned; needs `return`: `{"method": …, "params": {… "inputId": "$agentInput"}, "returned": "<path to the ids it confirms>"}`).
   Limeade only runs a message again once it's its own: handed back, or let go when the agent stopped cleanly. If the agent stops unexpectedly while holding one, it's **held** (shown under "Takes messages mid-turn") until that chat's next turn asks the agent whether it still keeps it.
3. `runtime_set` `replace` with the definition (each error says how to fix it; it tests on success). The test's `steering` step negotiates without spending anything.
4. Tell the user what `runtimes` with its id says under "Takes messages mid-turn": **Negotiated** (messages go into the running turn), **Set up, not negotiated yet** (run the test), **doesn't offer it** (with what was missing, such as a version), **negotiation failed**, or **the block can't be used** (it fails its checks: fix what it names). With no block, it says when the agent advertises an extension nobody set up. In those cases messages wait for the next turn; nothing is lost.

If the agent's protocol needs more than this (code, signatures, its own transport), it needs an adapter plugin (below), which handles messages mid-turn itself.
