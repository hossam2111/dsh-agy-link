// Model catalog for OpenAI Codex (reads ~/.codex/models_cache.json with clean fallbacks).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CodexModelEntry } from '../../common/codex-types.ts'
import { systemCodexDir } from '../../domain/codex/auth-files.ts'

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

const FALLBACK_MODELS: readonly CodexModelEntry[] = [
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', description: 'Flagship Codex model', contextWindow: 272_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', description: 'Fast agentic coding model', contextWindow: 272_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  { id: 'gpt-5.4', name: 'GPT-5.4', description: 'General-purpose frontier model', contextWindow: 272_000, efforts: DEFAULT_EFFORTS, defaultEffort: 'medium' },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', description: 'Codex coding specialist', contextWindow: 272_000, efforts: DEFAULT_EFFORTS, defaultEffort: 'medium' },
  { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', description: 'Previous Codex model', contextWindow: 272_000, efforts: DEFAULT_EFFORTS, defaultEffort: 'medium' },
  { id: 'gpt-5.1-codex-max', name: 'GPT-5.1 Codex Max', description: 'Extended reasoning Codex', contextWindow: 272_000, efforts: DEFAULT_EFFORTS, defaultEffort: 'high' },
]

interface RawCacheModel {
  slug?: string
  display_name?: string
  description?: string
  visibility?: string
  context_window?: number
  default_reasoning_level?: string
  supported_reasoning_levels?: Array<{ effort?: string }>
}

export function loadCodexModels(codexDir = systemCodexDir()): CodexModelEntry[] {
  const byId = new Map<string, CodexModelEntry>()
  try {
    const cachePath = join(codexDir, 'models_cache.json')
    if (existsSync(cachePath)) {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as { models?: RawCacheModel[] }
      for (const m of parsed.models ?? []) {
        if (!m.slug || m.visibility === 'hide') continue
        const efforts = (m.supported_reasoning_levels ?? [])
          .map((r) => r.effort)
          .filter((e): e is string => typeof e === 'string' && e.length > 0)
        byId.set(m.slug, {
          id: m.slug,
          name: m.display_name || m.slug,
          description: m.description,
          contextWindow: typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : 272_000,
          efforts: efforts.length > 0 ? efforts : DEFAULT_EFFORTS,
          defaultEffort: m.default_reasoning_level || 'medium',
        })
      }
    }
  } catch {
    // fall back to built-in list
  }

  for (const fb of FALLBACK_MODELS) {
    if (!byId.has(fb.id)) byId.set(fb.id, fb)
  }
  return [...byId.values()]
}

export function findCodexModel(modelId: string, codexDir = systemCodexDir()): CodexModelEntry | undefined {
  const models = loadCodexModels(codexDir)
  return models.find((m) => m.id === modelId)
}
