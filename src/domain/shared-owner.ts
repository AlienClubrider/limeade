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

/**
 * Why this hub may not use its fleet folder (events.log, status lines), or null when it may. The folder is
 * the Assistant's inbox, so a scratch or test hub that inherited the live hub's FLEET_HOME would put its
 * events in front of the live Assistant. A hub whose config or state is under the temp folder only uses a
 * fleet folder there too; any hub refuses one another hub (whose config folder still exists) has claimed.
 */
export function fleetDirProblem(fleetDir: string, configDir: string, stateDir: string, o: { tmp: string; mark: SharedOwnerMark | null; exists: (dir: string) => boolean; take?: boolean }): string | null {
  const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir.replace(/\/+$/, '')}/`)
  if ((under(configDir, o.tmp) || under(stateDir, o.tmp)) && !under(fleetDir, o.tmp)) {
    return `this hub's config or state is under ${o.tmp} but its fleet folder (${fleetDir}) isn't: a test hub would write into a live Assistant's events. Set FLEET_HOME to a folder under ${o.tmp} (or unset it).`
  }
  if (sharedOwner(o.mark, configDir, o).owns) return null
  return `the fleet folder ${fleetDir} belongs to the hub with config ${o.mark!.configDir}. Give this hub its own FLEET_HOME (or LIMEADE_FLEET=take to move it here).`
}
