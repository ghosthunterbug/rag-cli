import { existsSync, unlinkSync } from "fs";
import { chunksPath } from "../shared.js";
import { index } from "./index.js";

export async function reset(projectDir: string) {
  const cp = chunksPath(projectDir);

  if (existsSync(cp)) {
    unlinkSync(cp);
    console.log("[RAG] Deleted chunks.json");
  } else {
    console.log("[RAG] No index found, nothing to delete");
  }

  console.log("[RAG] Re-indexing from scratch...\n");
  await index(projectDir);
}
