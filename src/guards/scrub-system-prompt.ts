import type {
  LanguageModelV4Content,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";
import { AIRequestError } from "../errors.js";

export type ScrubSystemPromptAction = "block" | "redact";

export interface ScrubSystemPromptOptions {
  readonly minSpan?: number;
  readonly action?: ScrubSystemPromptAction;
}

const DEFAULT_MIN_SPAN = 40;
const REPLACEMENT = "[REDACTED]";

function extractSystemPrompts(prompt: LanguageModelV4Prompt): string[] {
  const out: string[] = [];
  for (const msg of prompt) {
    if (msg.role !== "system") continue;
    const content = msg.content as unknown;
    if (typeof content === "string" && content.length > 0) {
      out.push(content);
    }
  }
  return out;
}

function buildSpanIndex(
  systemTexts: readonly string[],
  minSpan: number,
): Set<string> {
  const spans = new Set<string>();
  for (const sys of systemTexts) {
    if (sys.length < minSpan) continue;
    for (let i = 0; i <= sys.length - minSpan; i++) {
      spans.add(sys.slice(i, i + minSpan));
    }
  }
  return spans;
}

interface Interval {
  start: number;
  end: number;
}

function findLeakedIntervals(
  output: string,
  spans: ReadonlySet<string>,
  minSpan: number,
): Interval[] {
  if (spans.size === 0 || output.length < minSpan) {
    return [];
  }

  const intervals: Interval[] = [];
  for (let i = 0; i <= output.length - minSpan; i++) {
    if (spans.has(output.slice(i, i + minSpan))) {
      const start = i;
      const end = i + minSpan;
      const prev = intervals[intervals.length - 1];
      if (prev && start <= prev.end) {
        prev.end = Math.max(prev.end, end);
      } else {
        intervals.push({ start, end });
      }
    }
  }
  return intervals;
}

function redactIntervals(text: string, intervals: readonly Interval[]): string {
  if (intervals.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const interval of intervals) {
    result += text.slice(cursor, interval.start) + REPLACEMENT;
    cursor = interval.end;
  }
  result += text.slice(cursor);
  return result;
}

function scrubText(
  text: string,
  spans: ReadonlySet<string>,
  minSpan: number,
  action: ScrubSystemPromptAction,
): string {
  const intervals = findLeakedIntervals(text, spans, minSpan);
  if (intervals.length === 0) return text;
  if (action === "block") {
    throw new AIRequestError("System prompt leakage detected", {
      reason: "bad_request",
      code: "system_prompt_leak",
    });
  }
  return redactIntervals(text, intervals);
}

export function scrubSystemPrompt(
  options: ScrubSystemPromptOptions = {},
): LanguageModelMiddleware {
  const minSpan = Math.max(1, Math.floor(options.minSpan ?? DEFAULT_MIN_SPAN));
  const action: ScrubSystemPromptAction = options.action ?? "redact";

  return {
    specificationVersion: "v4",

    async wrapGenerate({ doGenerate, params }) {
      const result = await doGenerate();
      const systemTexts = extractSystemPrompts(params.prompt);
      const spans = buildSpanIndex(systemTexts, minSpan);
      if (spans.size === 0) {
        return result;
      }

      const nextContent: LanguageModelV4Content[] = result.content.map((part) => {
        if (part.type === "text") {
          return {
            ...part,
            text: scrubText(part.text, spans, minSpan, action),
          };
        }
        return part;
      });

      return {
        ...result,
        content: nextContent,
        ...(result.structuredOutputText !== undefined
          ? {
              structuredOutputText: scrubText(
                result.structuredOutputText,
                spans,
                minSpan,
                action,
              ),
            }
          : {}),
      };
    },

    async wrapStream({ doStream, params }) {
      const streamResult = await doStream();
      const systemTexts = extractSystemPrompts(params.prompt);
      const spans = buildSpanIndex(systemTexts, minSpan);
      if (spans.size === 0) {
        return streamResult;
      }

      const buffers = new Map<string, string>();

      const flushBuffer = (
        id: string,
        controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
        flushAll: boolean,
      ) => {
        const buf = buffers.get(id);
        if (!buf) return;

        if (flushAll) {
          buffers.delete(id);
          const scrubbed = scrubText(buf, spans, minSpan, action);
          if (scrubbed.length > 0) {
            controller.enqueue({ type: "text-delta", id, delta: scrubbed });
          }
          return;
        }

        if (buf.length < minSpan) {
          return;
        }

        const intervals = findLeakedIntervals(buf, spans, minSpan);
        if (intervals.length > 0 && action === "block") {
          buffers.clear();
          throw new AIRequestError("System prompt leakage detected", {
            reason: "bad_request",
            code: "system_prompt_leak",
          });
        }

        // If a leak reaches near the tail of the current buffer, keep buffering so
        // the full contiguous leaked span is collapsed into a single [REDACTED].
        const lastInterval = intervals[intervals.length - 1];
        if (lastInterval && lastInterval.end > buf.length - minSpan) {
          const safeBefore = lastInterval.start;
          if (safeBefore > 0) {
            const prefix = buf.slice(0, safeBefore);
            const prefixIntervals = intervals.slice(0, -1);
            const scrubbed = redactIntervals(prefix, prefixIntervals);
            buffers.set(id, buf.slice(safeBefore));
            if (scrubbed.length > 0) {
              controller.enqueue({ type: "text-delta", id, delta: scrubbed });
            }
          }
          return;
        }

        // Hold back (minSpan - 1) chars so any span starting in the tail can be
        // detected completely before being emitted.
        const safeCutoff = buf.length - (minSpan - 1);
        if (safeCutoff <= 0) return;

        const prefix = buf.slice(0, safeCutoff);
        const tail = buf.slice(safeCutoff);
        const scrubbed = scrubText(prefix, spans, minSpan, action);
        buffers.set(id, tail);
        if (scrubbed.length > 0) {
          controller.enqueue({ type: "text-delta", id, delta: scrubbed });
        }
      };

      const transform = new TransformStream<
        LanguageModelV4StreamPart,
        LanguageModelV4StreamPart
      >({
        transform(chunk, controller) {
          if (chunk.type === "text-delta") {
            buffers.set(chunk.id, (buffers.get(chunk.id) ?? "") + chunk.delta);
            flushBuffer(chunk.id, controller, false);
            return;
          }

          if (chunk.type === "text-end") {
            flushBuffer(chunk.id, controller, true);
            controller.enqueue(chunk);
            return;
          }

          if (chunk.type === "finish") {
            for (const id of [...buffers.keys()]) {
              flushBuffer(id, controller, true);
            }
            controller.enqueue(chunk);
            return;
          }

          controller.enqueue(chunk);
        },

        flush(controller) {
          for (const id of [...buffers.keys()]) {
            flushBuffer(id, controller, true);
          }
        },
      });

      return {
        ...streamResult,
        stream: streamResult.stream.pipeThrough(transform),
      };
    },
  };
}
