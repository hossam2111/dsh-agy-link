import { createHash } from 'node:crypto'
// Converts DSH GenerateOptions into an OpenAI Responses API request payload.
import type { ContentBlock, GenerateOptions, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { CodexAuthMode } from '../../common/codex-types.ts'
import { toolCallIdOf } from '../continuation.ts'
import { isToolResultMessage } from '../prompt-text.ts'

const AGY_MIRROR_TOOL_NAME = 'agy_tool'
const MAX_AGY_HISTORY_OUTPUT_CHARS = 4_000

function blocksToText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const b of blocks) {
    if (b.type === 'text' && b.text) parts.push(b.text)
    else if (b.type === 'tool-result') parts.push(blocksToText(b.content))
  }
  return parts.join('\n')
}

function summarizeAgyMirrorCall(rawArgs?: string): string {
  if (!rawArgs) return '[Antigravity tool call]'
  try {
    const parsed = JSON.parse(rawArgs) as { tool?: unknown }
    if (typeof parsed?.tool === 'string' && parsed.tool.trim()) {
      return `[Antigravity tool: ${parsed.tool.trim()}]`
    }
  } catch {
    // ignore malformed args
  }
  return '[Antigravity tool call]'
}

function collectAgyMirrorCallIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>()
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const b of msg.content) {
      if (b.type === 'tool-call' && b.name === AGY_MIRROR_TOOL_NAME && b.id) {
        ids.add(String(b.id))
      }
    }
  }
  return ids
}

function mapUserMessage(msg: Message): unknown[] {
  const content: unknown[] = []
  for (const b of msg.content) {
    if (b.type === 'text') {
      content.push({ type: 'input_text', text: b.text })
    } else if (b.type === 'image') {
      const att = b.attachment as unknown as { mediaType?: string; data?: string; base64?: string }
      const b64 = att?.base64 ?? att?.data
      if (typeof b64 === 'string' && b64.length > 0) {
        const mime = att.mediaType || 'image/png'
        content.push({ type: 'input_image', image_url: `data:${mime};base64,${b64}` })
      }
    }
  }
  if (content.length === 0) content.push({ type: 'input_text', text: '' })
  return [{ type: 'message', role: 'user', content }]
}

function mapAssistantMessage(msg: Message): unknown[] {
  const items: unknown[] = []
  const textParts: unknown[] = []
  for (const b of msg.content) {
    if (b.type === 'text' && b.text) {
      textParts.push({ type: 'output_text', text: b.text })
    } else if (b.type === 'tool-call') {
      // Antigravity's synthetic agy_tool mirror must not be forwarded as a real
      // Responses API function_call (Codex does not have agy_tool declared).
      if (b.name === AGY_MIRROR_TOOL_NAME) {
        textParts.push({ type: 'output_text', text: summarizeAgyMirrorCall(b.arguments) })
        continue
      }
      if (textParts.length > 0) {
        items.push({ type: 'message', role: 'assistant', content: [...textParts] })
        textParts.length = 0
      }
      items.push({
        type: 'function_call',
        call_id: String(b.id),
        name: b.name,
        arguments: b.arguments || '{}',
      })
    }
  }
  if (textParts.length > 0) {
    items.push({ type: 'message', role: 'assistant', content: textParts })
  }
  return items
}

function toAgyOutputNote(output: string): unknown[] {
  const trimmed = output.trim()
  if (!trimmed) return []
  const clipped = trimmed.length > MAX_AGY_HISTORY_OUTPUT_CHARS
    ? `${trimmed.slice(0, MAX_AGY_HISTORY_OUTPUT_CHARS)}\n…[truncated]`
    : trimmed
  return [{
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: `[Antigravity tool output]\n${clipped}` }],
  }]
}

function mapToolMessage(msg: Message, agyMirrorIds: ReadonlySet<string>): unknown[] {
  const items: unknown[] = []
  for (const b of msg.content) {
    if (b.type === 'tool-result') {
      const id = b.toolCallId || toolCallIdOf(msg)
      if (!id) continue
      const callId = String(id)
      const output = blocksToText(b.content) || (b.isError ? 'Tool error' : '')
      if (agyMirrorIds.has(callId)) {
        items.push(...toAgyOutputNote(output))
      } else {
        items.push({ type: 'function_call_output', call_id: callId, output })
      }
    }
  }
  if (items.length > 0) return items

  // DSH 0.1.7+ promotes tool results to `role: 'tool'` with `toolCallId` on
  // the message itself and plain text/image blocks in `content`.
  const callId = toolCallIdOf(msg)
  if (!callId) return items
  const isError = Boolean((msg as { isError?: unknown }).isError)
  const output = blocksToText(msg.content) || (isError ? 'Tool error' : '')
  if (agyMirrorIds.has(callId)) {
    return toAgyOutputNote(output)
  }
  items.push({ type: 'function_call_output', call_id: callId, output })
  return items
}

interface ResponsesInputItem {
  type?: string
  call_id?: string
}

/**
 * Enforce Responses API's strict 1:1 `function_call` <-> `function_call_output`
 * pairing: drop orphaned outputs and synthesize an interrupted output for any
 * `function_call` whose result was aborted or truncated from history.
 */
function reconcileToolPairs(rawItems: unknown[]): unknown[] {
  const items = rawItems as ResponsesInputItem[]
  const calledIds = new Set<string>()
  const outputIds = new Set<string>()
  for (const item of items) {
    if (typeof item?.call_id !== 'string' || !item.call_id) continue
    if (item.type === 'function_call') calledIds.add(item.call_id)
    else if (item.type === 'function_call_output') outputIds.add(item.call_id)
  }

  const out: unknown[] = []
  const pendingMissing: string[] = []
  const flushPending = (): void => {
    while (pendingMissing.length > 0) {
      const callId = pendingMissing.shift()!
      out.push({
        type: 'function_call_output',
        call_id: callId,
        output: 'Tool call interrupted before output was recorded.',
      })
    }
  }

  for (const item of items) {
    if (item?.type === 'function_call_output' && (!item.call_id || !calledIds.has(item.call_id))) {
      continue
    }
    if (item?.type !== 'function_call') flushPending()
    out.push(item)
    if (item?.type === 'function_call' && item.call_id && !outputIds.has(item.call_id)) {
      outputIds.add(item.call_id)
      pendingMissing.push(item.call_id)
    }
  }
  flushPending()
  return out
}

function mapTools(tools?: readonly ToolSchema[]): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined
  const filtered = tools.filter((t) => t.name !== AGY_MIRROR_TOOL_NAME)
  if (filtered.length === 0) return undefined
  return filtered.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: false,
  }))
}

export function buildResponsesPayload(options: GenerateOptions, authMode: CodexAuthMode): Record<string, unknown> {
  const agyMirrorIds = collectAgyMirrorCallIds(options.messages)
  const rawInput: unknown[] = []
  for (const msg of options.messages) {
    if (isToolResultMessage(msg)) rawInput.push(...mapToolMessage(msg, agyMirrorIds))
    else if (msg.role === 'user') rawInput.push(...mapUserMessage(msg))
    else if (msg.role === 'assistant') rawInput.push(...mapAssistantMessage(msg))
    else rawInput.push(...mapToolMessage(msg, agyMirrorIds))
  }
  // Only rewrite wire IDs, after pairing, including synthetic interruption results.
  const input = reconcileToolPairs(rawInput) as ResponsesInputItem[]
  for (const item of input) {
    if (item.call_id && item.call_id.length > 64) {
      item.call_id = 'call_' + createHash('sha256').update(item.call_id).digest('base64url')
    }
  }

  const payload: Record<string, unknown> = {
    model: options.model,
    instructions: options.system?.trim() || 'You are a helpful assistant.',
    input,
    store: false,
    stream: true,
  }

  const tools = mapTools(options.tools)
  if (tools) payload.tools = tools

  if (options.reasoningEffort) {
    payload.reasoning = { effort: String(options.reasoningEffort), summary: 'auto' }
  }

  // Only pass max_output_tokens to the public API endpoint; ChatGPT Codex backend rejects it on some plans.
  if (authMode === 'api-key' && typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    payload.max_output_tokens = options.maxTokens
  }
  if (authMode === 'api-key' && typeof options.temperature === 'number') {
    payload.temperature = options.temperature
  }

  return payload
}
