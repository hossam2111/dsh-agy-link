// Converts DSH GenerateOptions into an OpenAI Responses API request payload.
import type { ContentBlock, GenerateOptions, Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { CodexAuthMode } from '../../common/codex-types.ts'

function blocksToText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const b of blocks) {
    if (b.type === 'text' && b.text) parts.push(b.text)
    else if (b.type === 'tool-result') parts.push(blocksToText(b.content))
  }
  return parts.join('\n')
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

function mapToolMessage(msg: Message): unknown[] {
  const items: unknown[] = []
  for (const b of msg.content) {
    if (b.type === 'tool-result') {
      items.push({
        type: 'function_call_output',
        call_id: String(b.toolCallId),
        output: blocksToText(b.content) || (b.isError ? 'Tool error' : ''),
      })
    }
  }
  return items
}

function mapTools(tools?: readonly ToolSchema[]): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return tools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: false,
  }))
}

export function buildResponsesPayload(options: GenerateOptions, authMode: CodexAuthMode): Record<string, unknown> {
  const input: unknown[] = []
  for (const msg of options.messages) {
    if (msg.role === 'user') input.push(...mapUserMessage(msg))
    else if (msg.role === 'assistant') input.push(...mapAssistantMessage(msg))
    else input.push(...mapToolMessage(msg))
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
