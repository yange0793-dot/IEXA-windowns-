import type { AgentMessage } from '../providers/types';
/**
 * Build the image-bearing history sent to a provider without changing the
 * lossless in-memory transcript. A user turn includes its assistant/tool
 * follow-up messages, whose role is also `user` for tool results.
 *
 * `keepLastUserTurns=0` is the explicit opt-out and retains every image.
 */
export declare function projectImageHistory(messages: AgentMessage[], keepLastUserTurns?: number): AgentMessage[];
export declare const historicalImagePlaceholder = "[Historical image omitted from provider request.]";
//# sourceMappingURL=ImageHistory.d.ts.map