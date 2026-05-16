import { readFileSync, existsSync } from "fs";
import {
  loadApiKey, chunksPath,
  TOP_K, cosineSimilarity, embedQuery as embed,
  type Chunk,
} from "../shared.js";

export async function query(projectDir: string, question: string) {
  const cp = chunksPath(projectDir);
  if (!existsSync(cp)) throw new Error("Not indexed. Run 'rag index' first.");

  const chunks: Chunk[] = JSON.parse(readFileSync(cp, "utf-8"));
  console.log(`[RAG] ${chunks.length} chunks loaded`);

  const apiKey = loadApiKey(projectDir);
  if (!apiKey) throw new Error("API key missing in rag/.env");

  const queryEmbedding = await embed(question, apiKey);
  if (queryEmbedding.length === 0) throw new Error("Embedding failed");

  const scored = chunks
    .map((c) => ({ ...c, score: cosineSimilarity(queryEmbedding, c.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);

  console.log(`\n══ Question: "${question}" ══\n`);
  for (let i = 0; i < scored.length; i++) {
    const r = scored[i];
    const pct = (r.score * 100).toFixed(1);
    console.log(`#${i + 1} — ${r.file}:${r.startLine} — score: ${pct}%`);
    console.log(r.text.length > 400 ? r.text.slice(0, 400) + "..." : r.text);
    console.log();
  }
}
