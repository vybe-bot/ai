import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const cachedDatabases = new Map<string, DatabaseSync>();
let exitHookRegistered = false;
let warnedInMemoryFallback = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const db of cachedDatabases.values()) {
      try {
        db.close();
      } catch {
        // Ignore close errors during exit.
      }
    }
    cachedDatabases.clear();
  });
}

export function getCachedDatabase(filePath: string): DatabaseSync {
  const resolved = resolve(filePath);
  const existing = cachedDatabases.get(resolved);
  if (existing) return existing;

  ensureExitHook();
  const db = new DatabaseSync(resolved);
  cachedDatabases.set(resolved, db);
  return db;
}

export function warnInMemoryFallbackOnce(): void {
  if (warnedInMemoryFallback) return;
  warnedInMemoryFallback = true;
  console.warn(
    "[@vybebot/ai] PERSISTENT_DATA_DIR is unset; conversation memory is in RAM and will be lost on restart.",
  );
}

export function _closeAllCachedDatabasesForTest(): void {
  for (const db of cachedDatabases.values()) {
    try {
      db.close();
    } catch {
      // Ignore close errors in tests.
    }
  }
  cachedDatabases.clear();
}

export function _resetInMemoryWarningStateForTest(): void {
  warnedInMemoryFallback = false;
}

export function _getCachedDatabaseCount(): number {
  return cachedDatabases.size;
}
