import { describe, expect, it } from "vitest";
import { createCooldown } from "./cooldown.js";

describe("createCooldown", () => {
  it("enforces per-user perMinute limits and reports retryAfter", () => {
    let now = 1_000_000;
    const cooldown = createCooldown({ now: () => now });

    expect(cooldown.allow("user-1", { perMinute: 2 })).toBe(true);
    expect(cooldown.allow("user-1", { perMinute: 2 })).toBe(true);
    expect(cooldown.allow("user-1", { perMinute: 2 })).toBe(false);
    expect(cooldown.retryAfter("user-1", { perMinute: 2 })).toBe(60_000);

    // Different user is unaffected.
    expect(cooldown.allow("user-2", { perMinute: 2 })).toBe(true);
    expect(cooldown.retryAfter("user-2", { perMinute: 2 })).toBe(0);

    // Advance 30s -> still blocked, 30s left.
    now += 30_000;
    expect(cooldown.allow("user-1", { perMinute: 2 })).toBe(false);
    expect(cooldown.retryAfter("user-1", { perMinute: 2 })).toBe(30_000);

    // Advance past 60s -> allowed again.
    now += 30_001;
    expect(cooldown.retryAfter("user-1", { perMinute: 2 })).toBe(0);
    expect(cooldown.allow("user-1", { perMinute: 2 })).toBe(true);
  });

  it("supports resetting a single user or all users", () => {
    const cooldown = createCooldown();
    expect(cooldown.allow("u1", { perMinute: 1 })).toBe(true);
    expect(cooldown.allow("u1", { perMinute: 1 })).toBe(false);
    cooldown.reset("u1");
    expect(cooldown.allow("u1", { perMinute: 1 })).toBe(true);

    expect(cooldown.allow("u2", { perMinute: 1 })).toBe(true);
    cooldown.reset();
    expect(cooldown.allow("u1", { perMinute: 1 })).toBe(true);
    expect(cooldown.allow("u2", { perMinute: 1 })).toBe(true);
  });
});
