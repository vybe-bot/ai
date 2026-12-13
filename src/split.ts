import type { AISplitTarget } from "./types.js";

const TARGET_LIMITS: Readonly<Record<"discord" | "telegram", number>> = {
  discord: 2000,
  telegram: 4096,
};

interface OpenFence {
  readonly marker: string; // e.g. "```" or "~~~"
  readonly header: string; // e.g. "```ts"
}

function resolveLimit(target: AISplitTarget): number {
  if (typeof target === "number") {
    if (!Number.isInteger(target) || target < 1) {
      throw new RangeError(`Split limit must be a positive integer, got ${target}.`);
    }
    return target;
  }
  return TARGET_LIMITS[target];
}

function updateFenceState(chunk: string, initial: OpenFence | null): OpenFence | null {
  let state = initial;
  const lines = chunk.split("\n");
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (state === null) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2];
        // Backtick fences cannot contain backticks in the info string.
        if (marker[0] === "`" && info.includes("`")) continue;
        state = {
          marker,
          header: `${marker}${info.trimEnd()}`,
        };
      }
    } else {
      const closeChar = state.marker[0];
      const closeRe = new RegExp(`^${closeChar}{${state.marker.length},}\\s*$`);
      if (closeRe.test(trimmed)) {
        state = null;
      }
    }
  }
  return state;
}

function findSplitIndex(text: string, maxLen: number): number {
  if (text.length <= maxLen) return text.length;

  const window = text.slice(0, maxLen);

  // 1. Prefer paragraph break (\n\n)
  const paraIdx = window.lastIndexOf("\n\n");
  if (paraIdx > 0) {
    return paraIdx;
  }

  // 2. Prefer line break (\n)
  const lineIdx = window.lastIndexOf("\n");
  if (lineIdx > 0) {
    return lineIdx;
  }

  // 3. Prefer word break (space or tab)
  const spaceIdx = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t"));
  if (spaceIdx > 0) {
    return spaceIdx;
  }

  // 4. Hard split
  return maxLen;
}

export function splitMessage(text: string, target: AISplitTarget): string[] {
  const maxLength = resolveLimit(target);
  if (text.length === 0) return [];
  if (text.length <= maxLength) return [text];

  const parts: string[] = [];
  let remaining = text;
  let openFence: OpenFence | null = null;

  while (remaining.length > 0) {
    const prefix = openFence ? `${openFence.header}\n` : "";

    if (prefix.length + remaining.length <= maxLength) {
      parts.push(prefix + remaining);
      break;
    }

    // Reserve space for a possible closing fence if this chunk ends inside a code block.
    // Most fences are ``` (3 chars) + "\n" = 4 chars.
    const tentativeClosing = openFence ? `\n${openFence.marker}` : "\n```";
    const availableWithClosing = maxLength - prefix.length - tentativeClosing.length;
    const availableRaw = maxLength - prefix.length;

    if (availableRaw <= 0) {
      // Edge case: tiny custom maxLength smaller than the fence header itself.
      // Fall back to hard splitting the raw remaining text.
      parts.push(remaining.slice(0, maxLength));
      remaining = remaining.slice(maxLength);
      openFence = null;
      continue;
    }

    let splitAt = findSplitIndex(remaining, availableRaw);
    let slice = remaining.slice(0, splitAt);
    let endFence = updateFenceState(slice, openFence);

    if (endFence !== null) {
      const closing = `\n${endFence.marker}`;
      if (prefix.length + slice.length + closing.length > maxLength) {
        const budget = Math.max(1, maxLength - prefix.length - closing.length);
        splitAt = findSplitIndex(remaining, budget);
        slice = remaining.slice(0, splitAt);
        endFence = updateFenceState(slice, openFence);
      }
      const chunk =
        endFence !== null
          ? `${prefix}${slice}\n${endFence.marker}`
          : `${prefix}${slice}`;
      parts.push(chunk);
    } else {
      // Also guard against a tiny budget if a fence opened and closed cleanly.
      if (availableWithClosing > 0 && prefix.length + slice.length > maxLength) {
        splitAt = findSplitIndex(remaining, availableRaw);
        slice = remaining.slice(0, splitAt);
      }
      parts.push(prefix + slice);
    }

    // Advance remaining, skipping leading newline/space delimiter that we split on
    let nextStart = splitAt;
    if (remaining.slice(nextStart, nextStart + 2) === "\n\n") {
      nextStart += 2;
    } else if (
      remaining[nextStart] === "\n" ||
      remaining[nextStart] === " " ||
      remaining[nextStart] === "\t"
    ) {
      nextStart += 1;
    }

    remaining = remaining.slice(nextStart);
    openFence = endFence;
  }

  return parts;
}
