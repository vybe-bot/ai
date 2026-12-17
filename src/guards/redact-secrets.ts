import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Content,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

const REPLACEMENT = "[REDACTED]";

const SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replace: string | ((match: string, ...args: string[]) => string);
}> = [
  // Specific API key prefixes before generic `sk-`
  { pattern: /\bsk-proj-[A-Za-z0-9_-]{10,}\b/g, replace: REPLACEMENT },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{10,}\b/g, replace: REPLACEMENT },
  { pattern: /\bsk-or-[A-Za-z0-9_-]{10,}\b/g, replace: REPLACEMENT },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replace: REPLACEMENT },
  { pattern: /\bgsk_[A-Za-z0-9_-]{16,}\b/g, replace: REPLACEMENT },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: REPLACEMENT },
  { pattern: /\bxai-[A-Za-z0-9_-]{16,}\b/g, replace: REPLACEMENT },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: REPLACEMENT },
  { pattern: /\bghp_[A-Za-z0-9]{20,}\b/g, replace: REPLACEMENT },
  // Bearer tokens
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_m, prefix: string) => `${prefix}${REPLACEMENT}`,
  },
  // Email addresses
  {
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: REPLACEMENT,
  },
  // Phone numbers (formatted US/intl or E.164 with leading +)
  {
    pattern:
      /(?<!\w)(?:\+\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g,
    replace: REPLACEMENT,
  },
  {
    pattern: /(?<!\w)\+\d{1,3}[-.\s]?\d{6,14}\b/g,
    replace: REPLACEMENT,
  },
];

export function redactSecretText(text: string): string {
  let out = text;
  for (const rule of SECRET_PATTERNS) {
    if (typeof rule.replace === "string") {
      out = out.replace(rule.pattern, rule.replace);
    } else {
      out = out.replace(rule.pattern, rule.replace);
    }
  }
  return out;
}

function redactMessage(msg: LanguageModelV4Message): LanguageModelV4Message {
  const content = msg.content as unknown;
  if (typeof content === "string") {
    return {
      ...msg,
      content: redactSecretText(content),
    } as LanguageModelV4Message;
  }

  if (Array.isArray(content)) {
    const nextParts = content.map((part) => {
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string"
      ) {
        return {
          ...part,
          text: redactSecretText(part.text),
        };
      }
      return part;
    });
    return {
      ...msg,
      content: nextParts,
    } as LanguageModelV4Message;
  }

  return msg;
}

function redactPrompt(prompt: LanguageModelV4Prompt): LanguageModelV4Prompt {
  return prompt.map(redactMessage);
}

const STREAM_HOLD_CHARS = 96;

function findSafeCutIndex(buffer: string): number {
  if (buffer.length <= STREAM_HOLD_CHARS * 2) {
    return 0;
  }
  const searchEnd = buffer.length - STREAM_HOLD_CHARS;
  // Cut at a newline or whitespace where the following non-whitespace token is still buffered.
  for (let i = searchEnd; i > 0; i--) {
    const ch = buffer[i];
    if (ch === "\n" || ch === "\t" || ch === " ") {
      // Avoid splitting right after "Bearer" so "Bearer <token>" stays together.
      const before = buffer.slice(Math.max(0, i - 6), i);
      if (/bearer/i.test(before)) continue;
      return i + 1;
    }
  }
  return Math.max(0, buffer.length - STREAM_HOLD_CHARS * 2);
}

export function redactSecrets(): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",

    async transformParams({ params }): Promise<LanguageModelV4CallOptions> {
      return {
        ...params,
        prompt: redactPrompt(params.prompt),
      };
    },

    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      const nextContent: LanguageModelV4Content[] = result.content.map((part) => {
        if (part.type === "text") {
          return {
            ...part,
            text: redactSecretText(part.text),
          };
        }
        return part;
      });
      return {
        ...result,
        content: nextContent,
        ...(result.structuredOutputText !== undefined
          ? { structuredOutputText: redactSecretText(result.structuredOutputText) }
          : {}),
      };
    },

    async wrapStream({ doStream }) {
      const streamResult = await doStream();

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
            const scrubbed = redactSecretText(combined);
            emitAndConsume(scrubbed, combined.length, controller);
          }
          drainCompletedEmptySegments(controller);
          segments.length = 0;
          return;
        }

        const cut = findSafeCutIndex(combined);
        if (cut <= 0) return;

        const prefix = combined.slice(0, cut);
        const scrubbed = redactSecretText(prefix);
        emitAndConsume(scrubbed, cut, controller);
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
