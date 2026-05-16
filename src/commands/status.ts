import { readFileSync, existsSync, statSync } from "fs";
import { chunksPath, ragDir } from "../shared.js";
import { resolve } from "path";
import type { Chunk } from "../shared.js";

export async function status(projectDir: string) {
  const cp = chunksPath(projectDir);

  if (!existsSync(cp)) {
    console.log("[RAG] Not indexed. Run 'rag index' first.");
    return;
  }

  const chunks: Chunk[] = JSON.parse(readFileSync(cp, "utf-8"));
  const files = [...new Set(chunks.map((c) => c.file))];
  const sizeMB = (statSync(cp).size / 1024 / 1024).toFixed(1);
  const lastModified = statSync(cp).mtime.toLocaleString();

  // Config
  const configPath = resolve(ragDir(projectDir), "config.json");
  let patterns: string[] = [];
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    patterns = config.patterns || [];
  }

  console.log(`\n══ RAG Status ══\n`);
  console.log(`  Project:      ${projectDir}`);
  console.log(`  Chunks:       ${chunks.length}`);
  console.log(`  Files:        ${files.length}`);
  console.log(`  Size:         ${sizeMB} MB`);
  console.log(`  Last indexed: ${lastModified}`);
  console.log(`  Patterns:     ${patterns.join(", ")}`);
  console.log();
}
