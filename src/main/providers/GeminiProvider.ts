import { readDiagnosticResponse } from '../encoding/DiagnosticDecoder';
import { ProviderError } from './ProviderError';
// =============================================================================
// iExA PC - Gemini Provider
// Mirrors iOS GeminiProvider.swift + GeminiAgentProvider.swift
// Uses Google Gemini API with SSE streaming
// =============================================================================

import { AgentMessage, AgentToolDefinition, AgentStreamEvent, AgentStopReason, ProviderConfig, toolParamSchema } from './types';
import { fetchWithRetry, readSSEFrames } from './stream-utils';

export class GeminiProvider {
  readonly name: string = 'gemini';
  readonly model: string;
  private apiKey: string;
  private userAgent?: string;
  private baseURL: string;
  private thinkingLevel: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  readonly defaultMaxTokens: number = 64000;

  constructor(config: ProviderConfig) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.userAgent = config.userAgent;
    this.baseURL = config.baseURL || 'https://generativelanguage.googleapis.com/v1beta';
    this.thinkingLevel = config.thinkingLevel || 'medium';
  }

  async *streamMessage(
    messages: AgentMessage[],
    systemPrompt: string,
    tools: AgentToolDefinition[],
    maxTokens: number = 64000,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentStreamEvent> {
    const contents = this.convertMessages(messages);
    const geminiTools = this.convertTools(tools);

    const thinkingBudgetMap: Record<string, number> = {
      off: 0,
      low: 1024,
      medium: 8192,
      high: 16384,
      xhigh: 32768,
      max: 32768,
      ultra: 32768,
    };
    const thinkingBudget = thinkingBudgetMap[this.thinkingLevel] ?? 8192;
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: maxTokens,
      temperature: 0.7,
    };
    // Gemini 2.5 thinking models
    if (thinkingBudget > 0) {
      generationConfig.thinkingConfig = { thinkingBudget };
    } else {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const body: Record<string, unknown> = {
      contents,
      generationConfig,
    };

    if (systemPrompt) {
      body.systemInstruction = {
        parts: [{ text: systemPrompt }],
      };
    }

    if (geminiTools.length > 0) {
      body.tools = [{ functionDeclarations: geminiTools }];
    }

    const url = new URL(this.baseURL);
    const basePath = url.pathname.replace(/\/+$/, '');
    const apiPath = /\/v1(?:beta|alpha)?$/i.test(basePath) ? basePath : `${basePath}/v1beta`;
    url.pathname = `${apiPath}/models/${this.model.replace(/^models\//, '')}:streamGenerateContent`;
    url.searchParams.set('alt', 'sse');
    url.searchParams.set('key', this.apiKey);

    const response = await fetchWithRetry(url, {
      method: 'POST',
      userAgent: this.userAgent,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) {
      const errorText = await readDiagnosticResponse(response);
      throw ProviderError.http(response.status, errorText, 'Gemini');
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body');

    let startedText = false;
    let inputTokens = 0;
    let candidateTokens = 0;
    let thoughtTokens = 0;
    let cacheReadTokens = 0;
    let sawUsage = false;
    let pendingStopReason: AgentStopReason | undefined;
    let blockedReason = '';
    let blockedMessage = '';
    const rawParts: Record<string, unknown>[] = [];
    const emittedFunctionCalls = new Map<string, Record<string, unknown>>();
    const tokenCount = (value: unknown): number => {
      const count = Number(value);
      return Number.isFinite(count) && count > 0 ? count : 0;
    };

    try {
      for await (const frame of readSSEFrames(reader, signal)) {
          const data = frame.data;
          if (data === '[DONE]') {
            pendingStopReason ??= emittedFunctionCalls.size ? 'toolUse' : 'endTurn';
            break;
          }

          try {
            const event = JSON.parse(data);
            ProviderError.throwIfErrorFrame(event, frame.event);

            // Usage is a cumulative snapshot and may be sent without candidates,
            // including a separate tail frame after the finish reason.
            const usage = event.usageMetadata;
            if (usage) {
              sawUsage = true;
              if (usage.promptTokenCount !== undefined) inputTokens = tokenCount(usage.promptTokenCount);
              if (usage.candidatesTokenCount !== undefined) candidateTokens = tokenCount(usage.candidatesTokenCount);
              if (usage.thoughtsTokenCount !== undefined) thoughtTokens = tokenCount(usage.thoughtsTokenCount);
              if (usage.cachedContentTokenCount !== undefined) cacheReadTokens = tokenCount(usage.cachedContentTokenCount);
            }
            const feedback = event.promptFeedback;
            if (feedback?.blockReason && feedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
              pendingStopReason = 'refusal';
              blockedReason = String(feedback.blockReason);
              blockedMessage = String(feedback.blockReasonMessage || '');
            }
            if (!event.candidates?.[0]) continue;

            const candidate = event.candidates[0];
            const content = candidate.content;

            if (content?.parts) {
              for (const part of content.parts) {
                if (part.functionCall) {
                  const currentToolName = part.functionCall.name;
                  const currentToolArgs = JSON.stringify(part.functionCall.args || {});
                  const callKey = part.functionCall.id ? `id:${part.functionCall.id}` : `${currentToolName}:${currentToolArgs}`;
                  const previous = emittedFunctionCalls.get(callKey);
                  // Retain a signature supplied by a repeated relay frame,
                  // while keeping one execution and one replay part per call.
                  if (previous) { Object.assign(previous, part); continue; }
                  emittedFunctionCalls.set(callKey, part);
                  rawParts.push(part);
                  const toolId = part.functionCall.id || ('gemini_tool_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
                  yield {
                    type: 'contentBlockStart',
                    block: { type: 'toolUse', id: toolId, name: currentToolName },
                  };
                  yield {
                    type: 'toolInputDelta',
                    name: currentToolName,
                    accumulated: currentToolArgs,
                    id: toolId,
                  };
                  yield {
                    type: 'toolCallComplete',
                    id: toolId,
                    name: currentToolName,
                    args: part.functionCall.args || {},
                  };
                  continue;
                }
                rawParts.push(part);
                if (part.thought === true) {
                  if (part.text && this.thinkingLevel !== 'off') yield { type: 'thinkingDelta', text: part.text };
                } else if (part.text) {
                  if (!startedText) {
                    startedText = true;
                    yield { type: 'contentBlockStart', block: { type: 'text' } };
                  }
                  yield { type: 'textDelta', text: part.text };
                }
              }
            }

            // Finish reason
            if (candidate.finishReason) {
              if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT'].includes(candidate.finishReason)) {
                pendingStopReason = 'refusal';
                blockedReason = candidate.finishReason;
                blockedMessage = String(candidate.finishMessage || '');
              } else if (pendingStopReason !== 'refusal') {
                pendingStopReason = candidate.finishReason === 'MAX_TOKENS' ? 'maxTokens'
                  : emittedFunctionCalls.size ? 'toolUse' : 'endTurn';
              }
            }
          } catch (e) {
            if (e instanceof SyntaxError) continue;
            throw e;
          }
      }
      if (!pendingStopReason) throw new ProviderError('STREAM_TERMINATED', 'Provider stream terminated before completion', true);
      for (const part of rawParts) yield { type: 'geminiPart', part };
      if (pendingStopReason === 'refusal' && !startedText) {
        yield { type: 'contentBlockStart', block: { type: 'text' } };
        yield { type: 'textDelta', text: blockedMessage || `Response blocked by Gemini (${blockedReason}).` };
      }
      if (sawUsage) {
        const cacheRead = Math.min(cacheReadTokens, inputTokens);
        yield { type: 'usage', usage: {
          inputTokens, outputTokens: candidateTokens + thoughtTokens,
          ...(cacheRead > 0 ? { cacheReadInputTokens: cacheRead } : {}),
        } };
      }
      yield { type: 'done', stopReason: pendingStopReason };
    } finally {
      reader.releaseLock();
    }
  }

  private convertMessages(messages: AgentMessage[]): Record<string, unknown>[] {
    const contents: Record<string, unknown>[] = [];
    const nativeCallIds = new Set<string>();
    for (const message of messages) for (const part of message.geminiParts || []) {
      const call = part.functionCall as { id?: unknown } | undefined;
      if (typeof call?.id === 'string') nativeCallIds.add(call.id);
    }

    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.geminiParts?.length) {
        contents.push({ role: 'model', parts: msg.geminiParts });
        continue;
      }
      const parts: Record<string, unknown>[] = [];

      for (const part of msg.parts) {
        if (part.type === 'text') {
          parts.push({ text: part.text });
        } else if (part.type === 'toolUse') {
          parts.push({
            functionCall: {
              name: part.name,
              args: part.input,
            },
          });
        } else if (part.type === 'toolResult') {
          parts.push({
            functionResponse: {
              ...(nativeCallIds.has(part.id) ? { id: part.id } : {}),
              name: part.name,
              response: { result: part.content },
            },
          });
        } else if (part.type === 'imageData') {
          parts.push({
            inlineData: {
              mimeType: part.mimeType,
              data: part.data.toString('base64'),
            },
          });
        }
      }

      contents.push({
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts: parts.length > 0 ? parts : [{ text: '' }],
      });
    }

    return contents;
  }

  private convertTools(tools: AgentToolDefinition[]): Record<string, unknown>[] {
    return tools.map((tool) => tool.inputSchema ? {
      name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema,
    } : ({
      name: tool.name,
      description: tool.description,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Object.entries(tool.parameters).map(([key, param]) => [
            key,
            { ...toolParamSchema(param), type: param.type.toUpperCase() },
          ])
        ),
        required: tool.required,
      },
    }));
  }
}
