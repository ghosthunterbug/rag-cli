import { readFileSync, existsSync } from "fs";
import { chunksPath } from "../shared.js";
import type { Chunk } from "../shared.js";

export async function files(projectDir: string) {
  const cp = chunksPath(projectDir);

  if (!existsSync(cp)) {
    console.log("[RAG] Not indexed. Run 'rag index' first.");
    return;
  }

  const chunks: Chunk[] = JSON.parse(readFileSync(cp, "utf-8"));
  const fileMap = new Map<string, number>();

  for (const c of chunks) {
    fileMap.set(c.file, (fileMap.get(c.file) || 0) + 1);
  }

  const sorted = [...fileMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));

  console.log(`\n══ Indexed Files (${sorted.length}) ══\n`);
  for (const [file, chunkCount] of sorted) {
    console.log(`  ${file} (${chunkCount} chunks)`);
  }
  console.log(`\n  Total: ${sorted.length} files, ${chunks.length} chunks`);
}
