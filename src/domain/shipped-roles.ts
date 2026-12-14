// Roles that ship with Limeade (defaults/roles/<id>.md) and the runtime+model combos each starts with.
// The first combo is the default; the hub puts the ones this computer can run first.

import { DEFAULT_CODEX_MODEL } from './models.ts'
import type { Combo } from './roles.ts'

export const SHIPPED_ROLE_COMBOS: Readonly<Record<string, readonly Combo[]>> = {
  designer: [
    { engine: 'claude', model: 'claude:opus', note: 'Design, polish, mock-ups' },
    { engine: 'codex', model: DEFAULT_CODEX_MODEL, note: 'Design, polish, mock-ups' },
  ],
}
