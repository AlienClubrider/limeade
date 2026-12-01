// What a registry agent says about itself over ACP (initialize, session/new): its modes, its models and
// how to pick one. Used by the keeper and the connection test.

import type { ConfigOption, Discovered } from '../domain/agent-registry.ts'

/** The session's own mode ids (session/new's `modes`). */
export function modeIds(opened: any): string[] {
  const list = opened?.modes?.availableModes
  return Array.isArray(list) ? list.map((m: any) => String(m?.id ?? '')).filter(Boolean) : []
}

/** The session config option that picks the model, if the agent has one. */
export function modelOption(opened: any): string | null {
  const opts = Array.isArray(opened?.configOptions) ? opened.configOptions : []
  const o = opts.find((c: any) => c?.category === 'model')
  return typeof o?.id === 'string' ? o.id : null
}

/** The session config options an agent offers (ACP configOptions; grouped values are flattened). */
export function configOptionsOf(list: unknown): ConfigOption[] | null {
  if (!Array.isArray(list)) return null
  return list.filter((c: any) => typeof c?.id === 'string' && c.id).map((c: any) => {
    const flat = Array.isArray(c.options) ? c.options.flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o])) : null
    const values = flat ? flat.map((o: any) => String(o?.value ?? '')).filter(Boolean) : null
    return { id: c.id, name: String(c.name ?? c.id), ...(typeof c.category === 'string' ? { category: c.category } : {}), values }
  })
}

/** Each config option's current value, as the agent last reported it. */
export function currentValues(list: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (Array.isArray(list)) for (const c of list) if (typeof c?.id === 'string' && c.currentValue !== undefined && c.currentValue !== null) out.set(c.id, String(c.currentValue))
  return out
}

/** What a registry agent said about itself, for the hub to keep and show. */
export function discoveredFrom(init: any, opened: any): Omit<Discovered, 'at'> {
  const models = Array.isArray(opened?.models?.availableModels)
    ? opened.models.availableModels.map((m: any) => ({ id: String(m?.modelId ?? ''), label: String(m?.name ?? m?.modelId ?? '') })).filter((m: any) => m.id)
    : undefined
  const opt = modelOption(opened)
  const configOptions = configOptionsOf(opened?.configOptions)
  const optModels = opt ? (opened.configOptions.find((c: any) => c.id === opt)?.options ?? []).map((o: any) => ({ id: String(o?.value ?? ''), label: String(o?.name ?? o?.value ?? '') })).filter((m: any) => m.id) : undefined
  return {
    agentCapabilities: init?.agentCapabilities ?? {},
    ...(init?.agentInfo ? { agentInfo: { name: init.agentInfo.name, version: init.agentInfo.version } } : {}),
    modes: modeIds(opened),
    ...((optModels ?? models) ? { models: optModels ?? models } : {}),
    modelChoice: opt ? 'config' : opened?.models ? 'setModel' : null,
    ...(opt ? { modelConfigId: opt } : {}),
    ...(configOptions ? { configOptions } : {}),
  }
}

