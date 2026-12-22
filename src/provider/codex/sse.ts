// Parses OpenAI Responses API SSE streams into canonical DSH StreamChunks.
import { LlmError, type StreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'

interface ActiveToolCall {
  index: number
  callId: string
  name: string
  args: string
  closed: boolean
}

interface SseState {
  nextIndex: number
  textIndex: number | null
  textBuf: string
  reasonIndex: number | null
  reasonBuf: string
  toolCalls: Map<string, ActiveToolCall>
  emittedToolCall: boolean
  finished: boolean
}

function createState(): SseState {
  return {
    nextIndex: 0,
    textIndex: null,
    textBuf: '',
    reasonIndex: null,
    reasonBuf: '',
    toolCalls: new Map(),
    emittedToolCall: false,
    finished: false,
  }
}

function closeOpenText(st: SseState, out: StreamChunk[]): void {
  if (st.textIndex !== null) {
    out.push({ type: 'block-end', index: st.textIndex, block: { type: 'text', text: st.textBuf } })
    st.textIndex = null
    st.textBuf = ''
  }
}

function closeOpenReasoning(st: SseState, out: StreamChunk[]): void {
  if (st.reasonIndex !== null) {
    out.push({ type: 'block-end', index: st.reasonIndex, block: { type: 'reasoning', text: st.reasonBuf } })
    st.reasonIndex = null
    st.reasonBuf = ''
  }
}

function parseUsage(raw: Record<string, unknown> | undefined): TokenUsage | null {
  if (!raw) return null
  const totalIn = typeof raw.input_tokens === 'number' ? raw.input_tokens : 0
  const cached = typeof (raw.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens === 'number'
    ? ((raw.input_tokens_details as Record<string, unknown>).cached_tokens as number)
    : 0
  const outputTokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : 0
  const reasoningTokens = typeof (raw.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens === 'number'
    ? ((raw.output_tokens_details as Record<string, unknown>).reasoning_tokens as number)
    : undefined
  const inputTokens = Math.max(0, totalIn - cached)
  const totalTokens = typeof raw.total_tokens === 'number' ? raw.total_tokens : totalIn + outputTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
  }
}

function processTerminalEvent(type: string, ev: Record<string, unknown>, st: SseState, out: StreamChunk[]): void {
  if (type === 'response.completed' || type === 'response.incomplete') {
    closeOpenReasoning(st, out)
    closeOpenText(st, out)
    for (const tc of st.toolCalls.values()) {
      if (!tc.closed) {
        tc.closed = true
        out.push({
          type: 'block-end',
          index: tc.index,
          block: { type: 'tool-call', id: tc.callId as never, name: tc.name, arguments: tc.args || '{}' },
        })
      }
    }
    const resp = ev.response as Record<string, unknown> | undefined
    const usage = parseUsage(resp?.usage as Record<string, unknown> | undefined)
    if (usage) out.push({ type: 'usage', usage })
    const incReason = (resp?.incomplete_details as Record<string, unknown> | undefined)?.reason
    const kind = st.emittedToolCall
      ? 'tool-calls'
      : type === 'response.incomplete' && incReason === 'max_output_tokens'
        ? 'max-tokens'
        : 'stop'
    out.push({ type: 'finish', reason: { kind } })
    st.finished = true
    return
  }
  if (type === 'response.failed' || type === 'error') {
    const resp = ev.response as Record<string, unknown> | undefined
    const errObj = (resp?.error ?? ev.error ?? ev) as Record<string, unknown>
    const msg = typeof errObj.message === 'string' ? errObj.message : 'OpenAI Codex stream error'
    const code = typeof errObj.code === 'string' ? errObj.code : 'provider_error'
    throw new LlmError(msg, code)
  }
}

function processEvent(ev: Record<string, unknown>, st: SseState): StreamChunk[] {
  const out: StreamChunk[] = []
  const type = typeof ev.type === 'string' ? ev.type : ''

  if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
    const delta = typeof ev.delta === 'string' ? ev.delta : ''
    if (!delta) return out
    closeOpenText(st, out)
    if (st.reasonIndex === null) {
      st.reasonIndex = st.nextIndex++
      st.reasonBuf = ''
      out.push({ type: 'block-start', index: st.reasonIndex, blockType: 'reasoning' })
    }
    st.reasonBuf += delta
    out.push({ type: 'reasoning-delta', index: st.reasonIndex, text: delta })
    return out
  }

  if (type === 'response.reasoning_summary_text.done' || type === 'response.reasoning_text.done') {
    closeOpenReasoning(st, out)
    return out
  }

  if (type === 'response.output_text.delta') {
    const delta = typeof ev.delta === 'string' ? ev.delta : ''
    if (!delta) return out
    closeOpenReasoning(st, out)
    if (st.textIndex === null) {
      st.textIndex = st.nextIndex++
      st.textBuf = ''
      out.push({ type: 'block-start', index: st.textIndex, blockType: 'text' })
    }
    st.textBuf += delta
    out.push({ type: 'text-delta', index: st.textIndex, text: delta })
    return out
  }

  if (type === 'response.output_text.done') {
    closeOpenText(st, out)
    return out
  }

  if (type === 'response.output_item.added') {
    const item = ev.item as Record<string, unknown> | undefined
    if (item?.type === 'function_call') {
      closeOpenReasoning(st, out)
      closeOpenText(st, out)
      const itemId = String(item.id ?? item.call_id ?? st.nextIndex)
      const callId = String(item.call_id ?? item.id ?? `call_${st.nextIndex}`)
      const name = String(item.name ?? '')
      const index = st.nextIndex++
      st.toolCalls.set(itemId, { index, callId, name, args: '', closed: false })
      st.emittedToolCall = true
      out.push({ type: 'block-start', index, blockType: 'tool-call' })
    }
    return out
  }

  if (type === 'response.function_call_arguments.delta') {
    const itemId = String(ev.item_id ?? '')
    const delta = typeof ev.delta === 'string' ? ev.delta : ''
    const tc = st.toolCalls.get(itemId)
    if (tc && delta) {
      tc.args += delta
      out.push({
        type: 'tool-call-delta',
        index: tc.index,
        id: tc.callId as never,
        name: tc.name,
        argumentsDelta: delta,
      })
    }
    return out
  }

  if (type === 'response.output_item.done') {
    const item = ev.item as Record<string, unknown> | undefined
    if (item?.type === 'function_call') {
      const itemId = String(item.id ?? item.call_id ?? '')
      const tc = st.toolCalls.get(itemId)
      if (tc && !tc.closed) {
        tc.closed = true
        const finalArgs = typeof item.arguments === 'string' ? item.arguments : tc.args || '{}'
        out.push({
          type: 'block-end',
          index: tc.index,
          block: { type: 'tool-call', id: tc.callId as never, name: tc.name, arguments: finalArgs },
        })
      }
    }
    return out
  }

  processTerminalEvent(type, ev, st, out)
  return out
}

export async function* parseCodexSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<StreamChunk> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const st = createState()
  let buffer = ''

  try {
    while (true) {
      if (signal?.aborted) throw new LlmError('Aborted', 'aborted')
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        let ev: Record<string, unknown>
        try {
          ev = JSON.parse(data) as Record<string, unknown>
        } catch {
          continue
        }
        for (const chunk of processEvent(ev, st)) {
          yield chunk
        }
      }
    }
    if (!st.finished) {
      const tail: StreamChunk[] = []
      closeOpenReasoning(st, tail)
      closeOpenText(st, tail)
      for (const chunk of tail) yield chunk
      yield { type: 'finish', reason: { kind: st.emittedToolCall ? 'tool-calls' : 'stop' } }
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}
