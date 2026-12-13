import { describe, expect, it } from "vitest";
import { splitMessage } from "./split.js";

describe("splitMessage", () => {
  it("returns empty array for empty string", () => {
    expect(splitMessage("", "discord")).toEqual([]);
  });

  it("keeps text at exact Discord (2000) and Telegram (4096) limits as one chunk", () => {
    const exactDiscord = "a".repeat(2000);
    expect(splitMessage(exactDiscord, "discord")).toEqual([exactDiscord]);

    const overDiscord = "a".repeat(2001);
    const discordParts = splitMessage(overDiscord, "discord");
    expect(discordParts.length).toBe(2);
    expect(discordParts.every((p) => p.length <= 2000)).toBe(true);
    expect(discordParts.join("")).toBe(overDiscord);

    const exactTelegram = "b".repeat(4096);
    expect(splitMessage(exactTelegram, "telegram")).toEqual([exactTelegram]);

    const overTelegram = "b".repeat(4097);
    const telegramParts = splitMessage(overTelegram, "telegram");
    expect(telegramParts.length).toBe(2);
    expect(telegramParts.every((p) => p.length <= 4096)).toBe(true);
  });

  it("prefers paragraph breaks, then line breaks, then word breaks", () => {
    const text = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
    const parts = splitMessage(text, 30);
    expect(parts).toEqual([
      "First paragraph.",
      "Second paragraph.",
      "Third paragraph.",
    ]);

    const lines = "line one\nline two\nline three";
    expect(splitMessage(lines, 18)).toEqual(["line one\nline two", "line three"]);

    const words = "alpha beta gamma delta";
    expect(splitMessage(words, 11)).toEqual(["alpha beta", "gamma delta"]);
  });

  it("closes and reopens fenced code blocks across chunks without exceeding max length", () => {
    const codeLines = Array.from({ length: 12 }, (_, i) => `const x${i} = ${i};`);
    const text = `Here is code:\n\`\`\`ts\n${codeLines.join("\n")}\n\`\`\`\nDone.`;

    const parts = splitMessage(text, 80);
    expect(parts.length).toBeGreaterThan(1);

    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(80);
      // Every chunk must have balanced ``` fences!
      const fenceCount = (part.match(/^```/gm) ?? []).length;
      expect(fenceCount % 2).toBe(0);
    }

    // Reopened chunks preserve the language tag.
    expect(parts[1].startsWith("```ts\n")).toBe(true);
  });

  it("handles tilde fences (~~~) properly", () => {
    const text = "~~~python\n" + "print('hello')\n".repeat(10) + "~~~";
    const parts = splitMessage(text, 60);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(60);
      const fences = (part.match(/^~~~/gm) ?? []).length;
      expect(fences % 2).toBe(0);
    }
    expect(parts[1].startsWith("~~~python\n")).toBe(true);
  });

  it("throws RangeError for non-positive numeric limits", () => {
    expect(() => splitMessage("hello", 0)).toThrow(RangeError);
    expect(() => splitMessage("hello", -5)).toThrow(RangeError);
  });
});
