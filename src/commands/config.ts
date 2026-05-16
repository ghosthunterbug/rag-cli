import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve } from "path";
import { ragDir } from "../shared.js";

interface Config {
  patterns: string[];
  memoryDir: string;
  projectDir: string;
}

function configPath(projectDir: string): string {
  return resolve(ragDir(projectDir), "config.json");
}

function loadConfig(projectDir: string): Config {
  const cp = configPath(projectDir);
  if (!existsSync(cp)) {
    throw new Error("Not initialized. Run 'rag init' first.");
  }
  try {
    return JSON.parse(readFileSync(cp, "utf-8"));
  } catch {
    throw new Error("Corrupted config.json. Delete rag/config.json and run 'rag init' again.");
  }
}

function saveConfig(projectDir: string, cfg: Config) {
  writeFileSync(configPath(projectDir), JSON.stringify(cfg, null, 2));
}

export async function config(projectDir: string, args: string[]) {
  const cfg = loadConfig(projectDir);

  // No args = show config
  if (args.length === 0) {
    console.log(`\n══ RAG Config ══\n`);
    console.log(`  Project:    ${cfg.projectDir}`);
    console.log(`  Memory:     ${cfg.memoryDir || "(none)"}`);
    console.log(`  Patterns:`);
    for (const p of cfg.patterns) {
      console.log(`    - ${p}`);
    }
    console.log(`\n  Edit: rag config add "pattern" | rag config rm "pattern"`);
    return;
  }

  const action = args[0];
  const pattern = args.slice(1).join(" ");

  if (action === "add" && pattern) {
    if (cfg.patterns.includes(pattern)) {
      console.log(`[RAG] Pattern already exists: ${pattern}`);
      return;
    }
    cfg.patterns.push(pattern);
    saveConfig(projectDir, cfg);
    console.log(`[RAG] Added pattern: ${pattern}`);
    console.log(`[RAG] Run 'rag index' to re-index with new pattern.`);
    return;
  }

  if (action === "rm" && pattern) {
    const idx = cfg.patterns.indexOf(pattern);
    if (idx === -1) {
      console.log(`[RAG] Pattern not found: ${pattern}`);
      console.log(`  Current patterns: ${cfg.patterns.join(", ")}`);
      return;
    }
    cfg.patterns.splice(idx, 1);
    saveConfig(projectDir, cfg);
    console.log(`[RAG] Removed pattern: ${pattern}`);
    console.log(`[RAG] Run 'rag index' to re-index.`);
    return;
  }

  console.log('Usage:');
  console.log('  rag config                  Show current config');
  console.log('  rag config add "src/**/*.py" Add a pattern');
  console.log('  rag config rm "src/**/*.py"  Remove a pattern');
}
