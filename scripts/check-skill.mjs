import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(__dirname);
const skillDir = join(rootDir, "skill");

function walkMarkdown(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md")) {
      files.push(full);
    }
  }
  return files.sort();
}

const failures = [];
const checkSnippets = [];

const skillMdPath = join(skillDir, "SKILL.md");
if (!existsSync(skillMdPath)) {
  throw new Error("Missing skill/SKILL.md");
}

const mdFiles = walkMarkdown(skillDir);

for (const filePath of mdFiles) {
  const rel = relative(skillDir, filePath).replace(/\\/g, "/");
  const content = readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  if (rel === "SKILL.md") {
    if (lines.length > 150) {
      failures.push(`SKILL.md exceeds 150 lines (${lines.length} lines)`);
    }
    // Check all references/... paths mentioned in SKILL.md
    const refMatches = content.matchAll(/references\/[A-Za-z0-9._/-]+\.md/g);
    for (const match of refMatches) {
      const target = join(skillDir, match[0]);
      if (!existsSync(target)) {
        failures.push(`SKILL.md references missing file: ${match[0]}`);
      }
    }
  } else if (rel !== "references/api-reference.md") {
    if (lines.length < 60 || lines.length > 250) {
      failures.push(`${rel} line count ${lines.length} must be between 60 and 250`);
    }
    const firstNonEmpty = lines.find((l) => l.trim().length > 0) ?? "";
    if (!firstNonEmpty.startsWith("Use when:")) {
      failures.push(`${rel} must start with "Use when:" (found: ${JSON.stringify(firstNonEmpty)})`);
    }
    // Check relative .md links inside reference files
    const linkMatches = content.matchAll(/\]\(([^)]+\.md)\)/g);
    for (const match of linkMatches) {
      const href = match[1].split("#")[0];
      if (/^https?:\/\//i.test(href)) continue;
      const target = resolve(dirname(filePath), href);
      if (!existsSync(target)) {
        failures.push(`${rel} links to missing file: ${href}`);
      }
    }
  }

  // Extract fenced ts blocks marked with // @check
  const fenceRegex = /```ts[^\n]*\n([\s\S]*?)```/g;
  let idx = 0;
  for (const match of content.matchAll(fenceRegex)) {
    const code = match[1];
    if (code.includes("// @check")) {
      idx++;
      checkSnippets.push({
        id: `${rel}#${idx}`,
        code,
      });
    }
  }
}

if (checkSnippets.length === 0) {
  failures.push("Expected at least one // @check TypeScript snippet in skill/**/*.md");
}

// Typecheck every // @check snippet against the built package + installed types
const tempDir = mkdtempSync(join(tmpdir(), "vybebot-ai-check-skill-"));
try {
  const tsconfig = {
    compilerOptions: {
      target: "ES2024",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      typeRoots: [join(rootDir, "node_modules", "@types")],
      paths: {
        "@vybebot/ai": [join(rootDir, "dist", "index.d.ts")],
        "@vybebot/ai/models": [join(rootDir, "dist", "models.d.ts")],
        "@vybebot/ai/core": [join(rootDir, "dist", "core.d.ts")],
        "@vybebot/ai/assistant": [join(rootDir, "dist", "assistant.d.ts")],
        "@vybebot/ai/ingest": [join(rootDir, "dist", "ingest", "index.d.ts")],
        "@vybebot/ai/discord": [join(rootDir, "dist", "discord", "index.d.ts")],
        "@vybebot/ai/telegram": [join(rootDir, "dist", "telegram", "index.d.ts")],
        "@vybebot/ai/recipes": [join(rootDir, "dist", "recipes", "index.d.ts")],
        zod: [join(rootDir, "node_modules", "zod", "index.d.ts")],
        "discord.js": [join(rootDir, "node_modules", "discord.js", "typings", "index.d.ts")],
        grammy: [join(rootDir, "node_modules", "grammy", "out", "mod.d.ts")],
      },
    },
    include: ["./snippet-*.ts"],
  };
  writeFileSync(
    join(tempDir, "package.json"),
    JSON.stringify({ private: true, type: "module" }, null, 2),
  );
  writeFileSync(join(tempDir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));

  checkSnippets.forEach((snippet, i) => {
    const fileName = `snippet-${String(i + 1).padStart(2, "0")}.ts`;
    writeFileSync(
      join(tempDir, fileName),
      `// Source: ${snippet.id}\n${snippet.code}`,
      "utf8",
    );
  });

  const tscBin = join(rootDir, "node_modules", "typescript", "bin", "tsc");
  const res = spawnSync(
    process.execPath,
    [tscBin, "-p", join(tempDir, "tsconfig.json"), "--noEmit"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    failures.push(
      `Typecheck failed on // @check snippets:\n${res.stdout}\n${res.stderr}`,
    );
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error("check-skill failed:\n- " + failures.join("\n- "));
  process.exit(1);
}

console.log(
  `check-skill passed: ${mdFiles.length} markdown files, ${checkSnippets.length} // @check snippets verified.`,
);
