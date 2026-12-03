// The model list the app's picker shows (GET /models), also what roles' combos are checked against:
// Claude's models, Codex's once it's installed, added agents' own, then local models by machine.

import { claudeGroup, codexGroup, type ModelGroup } from '../domain/models.ts'
import type { AgentSetup, KeyValue, LocalModels } from '../ports.ts'
import type { AgentRegistry } from './agent-registry.ts'

export interface ModelListSources {
  localModels: LocalModels
  claudeVersions: KeyValue
  codex?: AgentSetup | null
  claude?: AgentSetup | null
  registry?: AgentRegistry | null
}

export interface ModelList {
  groups: ModelGroup[]
  agents: Record<string, { installed: boolean; signedIn: boolean; name?: string; custom?: true }>
}

export async function modelList(o: ModelListSources): Promise<ModelList> {
  const [local, codex, claude, registered, registeredAgents] = await Promise.all([
    o.localModels.groups().catch(() => []),
    o.codex?.status().catch(() => null) ?? null,
    o.claude?.status().catch(() => null) ?? null,
    o.registry?.groups().catch(() => []) ?? [],
    o.registry?.pickerAgents().catch(() => ({})) ?? {},
  ])
  // Codex's own models show (not pickable until it's signed in) once it's installed; local models work in it either way.
  return {
    groups: [claudeGroup(o.claudeVersions.get(), claude ?? undefined), ...(codex?.installed ? [codexGroup(codex)] : []), ...registered, ...local],
    agents: {
      ...registeredAgents,
      claude: claude ? { installed: claude.installed, signedIn: claude.signedIn } : { installed: true, signedIn: true },
      ...(o.codex ? { codex: codex ? { installed: codex.installed, signedIn: codex.signedIn } : { installed: false, signedIn: false } } : {}),
    },
  }
}
