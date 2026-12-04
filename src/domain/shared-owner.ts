// Which Limeade looks after the user's shared agent config (~/.claude, ~/.codex): the skills that ship with
// Limeade, the default Assistant. Those skills name one hub's own `limeade` command, so only one hub may write
// them: the one that claimed them first. A second hub on the same home (a scratch or test copy with its own
// CONFIG_DIR) leaves them alone, or it would point the live agents at a throwaway hub. Pure rules.

export interface SharedOwnerMark {
  /** The config folder of the hub that looks after the shared config. */
  configDir: string
  at?: string
}

/**
 * Whether this hub (its config folder) looks after the shared config, and whether it should write the mark.
 * It does when nobody has claimed it, when it's the one that did, when the one that did is gone (its config
 * folder no longer exists), or when told to take it over (LIMEADE_SHARED=take).
 */
export function sharedOwner(mark: SharedOwnerMark | null, configDir: string, o: { exists: (dir: string) => boolean; take?: boolean }): { owns: boolean; claim: boolean } {
  if (o.take) return { owns: true, claim: mark?.configDir !== configDir }
  if (!mark || typeof mark.configDir !== 'string' || !mark.configDir) return { owns: true, claim: true }
  if (mark.configDir === configDir) return { owns: true, claim: false }
  if (!o.exists(mark.configDir)) return { owns: true, claim: true }
  return { owns: false, claim: false }
}

/** A mark file's contents, or null when it's missing or unreadable. */
export function parseOwnerMark(text: string | null): SharedOwnerMark | null {
  if (!text) return null
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && typeof v.configDir === 'string' ? { configDir: v.configDir, at: typeof v.at === 'string' ? v.at : undefined } : null
  } catch {
    return null
  }
}
