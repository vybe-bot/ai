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

      interface TextSegment {
        id: string;
        text: string;
        startChunk?: Extract<LanguageModelV4StreamPart, { type: "text-start" }>;
        started: boolean;
        endChunk?: Extract<LanguageModelV4StreamPart, { type: "text-end" }>;
      }

      const segments: TextSegment[] = [];

      const findOpenSegment = (id: string): TextSegment | undefined => {
        for (let i = segments.length - 1; i >= 0; i--) {
          if (segments[i].id === id && !segments[i].endChunk) {
            return segments[i];
          }
        }
        return undefined;
      };

      const emitSegmentStart = (
        seg: TextSegment,
        controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
      ) => {
        if (!seg.started && seg.startChunk) {
          controller.enqueue(seg.startChunk);
          seg.startChunk = undefined;
        }
        seg.started = true;
      };

      const drainCompletedEmptySegments = (
        controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
      ) => {
        while (
          segments.length > 0 &&
          segments[0].text.length === 0 &&
          segments[0].endChunk
        ) {
          const seg = segments.shift()!;
          emitSegmentStart(seg, controller);
          controller.enqueue(seg.endChunk!);
        }
      };

      const emitAndConsume = (
        scrubbed: string,
        consumeLen: number,
        controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
      ) => {
        const target =
          segments.find((s) => s.text.length > 0) ?? segments[0];
        if (scrubbed.length > 0 && target) {
          emitSegmentStart(target, controller);
          controller.enqueue({
            type: "text-delta",
            id: target.id,
            delta: scrubbed,
          });
        }

        let remaining = consumeLen;
        let idx = 0;
        while (remaining > 0 && idx < segments.length) {
          const seg = segments[idx];
          if (seg.text.length <= remaining) {
            remaining -= seg.text.length;
            seg.text = "";
            if (seg.endChunk) {
              emitSegmentStart(seg, controller);
              controller.enqueue(seg.endChunk);
              segments.splice(idx, 1);
            } else {
              idx++;
            }
          } else {
            seg.text = seg.text.slice(remaining);
            remaining = 0;
          }
        }
        drainCompletedEmptySegments(controller);
      };

      const flushBuffer = (
        controller: TransformStreamDefaultController<LanguageModelV4StreamPart>,
        flushAll: boolean,
      ) => {
        const combined = segments.map((s) => s.text).join("");

        if (flushAll) {
          if (combined.length > 0) {
            const scrubbed = scrubText(combined, spans, minSpan, action);
            emitAndConsume(scrubbed, combined.length, controller);
          }
          drainCompletedEmptySegments(controller);
          segments.length = 0;
          return;
        }

        if (combined.length < minSpan) {
          return;
        }

        const intervals = findLeakedIntervals(combined, spans, minSpan);
        if (intervals.length > 0 && action === "block") {
          segments.length = 0;
          throw new AIRequestError("System prompt leakage detected", {
            reason: "bad_request",
            code: "system_prompt_leak",
          });
        }

        // If a leak reaches near the tail of the current buffer, keep buffering so
        // the full contiguous leaked span is collapsed into a single [REDACTED].
        const lastInterval = intervals[intervals.length - 1];
        if (lastInterval && lastInterval.end > combined.length - minSpan) {
          const safeBefore = lastInterval.start;
          if (safeBefore > 0) {
            const prefix = combined.slice(0, safeBefore);
            const prefixIntervals = intervals.slice(0, -1);
            const scrubbed = redactIntervals(prefix, prefixIntervals);
            emitAndConsume(scrubbed, safeBefore, controller);
          }
          return;
        }

        // Hold back (minSpan - 1) chars so any span starting in the tail can be
        // detected completely before being emitted.
        const safeCutoff = combined.length - (minSpan - 1);
        if (safeCutoff <= 0) return;

        const prefix = combined.slice(0, safeCutoff);
        const scrubbed = scrubText(prefix, spans, minSpan, action);
        emitAndConsume(scrubbed, safeCutoff, controller);
      };

      const transform = new TransformStream<
        LanguageModelV4StreamPart,
        LanguageModelV4StreamPart
      >({
        transform(chunk, controller) {
          if (chunk.type === "text-start") {
            segments.push({
              id: chunk.id,
              text: "",
              startChunk: chunk,
              started: false,
            });
            return;
          }

          if (chunk.type === "text-delta") {
            let seg = findOpenSegment(chunk.id);
            if (!seg) {
              seg = { id: chunk.id, text: "", started: true };
              segments.push(seg);
            }
            seg.text += chunk.delta;
            flushBuffer(controller, false);
            return;
          }

          if (chunk.type === "text-end") {
            const seg = findOpenSegment(chunk.id);
            if (seg) {
              seg.endChunk = chunk;
              flushBuffer(controller, false);
              drainCompletedEmptySegments(controller);
            } else {
              controller.enqueue(chunk);
            }
            return;
          }

          if (chunk.type === "stream-start" || chunk.type === "response-metadata") {
            controller.enqueue(chunk);
            return;
          }

          flushBuffer(controller, true);
          controller.enqueue(chunk);
        },

        flush(controller) {
          flushBuffer(controller, true);
        },
      });

      return {
        ...streamResult,
        stream: streamResult.stream.pipeThrough(transform),
      };
    },
  };
}
