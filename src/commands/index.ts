import { readFileSync, writeFileSync, existsSync, globSync } from "fs";
import { resolve, relative } from "path";
import {
  loadApiKey, ragDir, chunksPath,
  CHUNK_SIZE, CHUNK_OVERLAP, BATCH_SIZE,
  embedBatch, type Chunk,
} from "../shared.js";

interface Config {
  patterns: string[];
  memoryDir: string;
  projectDir: string;
}

function loadConfig(projectDir: string): Config {
  const configPath = resolve(ragDir(projectDir), "config.json");
  if (!existsSync(configPath)) {
    throw new Error("Not initialized. Run 'rag init' first.");
  }
  return JSON.parse(readFileSync(configPath, "utf-8"));
}

function findFiles(patterns: string[], baseDir: string): string[] {
  const files: string[] = [];
  for (const pattern of patterns) {
    try {
      const matches = globSync(pattern, { cwd: baseDir }) as string[];
      for (const m of matches) files.push(resolve(baseDir, m));
    } catch {}
  }
  return [...new Set(files)];
}

function findMemoryFiles(memoryDir: string): string[] {
  if (!memoryDir || !existsSync(memoryDir)) return [];
  try {
    const matches = globSync("*.md", { cwd: memoryDir }) as string[];
    return matches.map((m) => resolve(memoryDir, m));
  } catch { return []; }
}

function chunkFile(filePath: string, label: string): Chunk[] {
  const content = readFileSync(filePath, "utf-8");
  if (!content.trim()) return [];
  const chunks: Chunk[] = [];
  let offset = 0, chunkIndex = 0;
  while (offset < content.length) {
    const end = Math.min(offset + CHUNK_SIZE, content.length);
    const text = content.slice(offset, end);
    const startLine = content.slice(0, offset).split("\n").length;
    chunks.push({
      id: `${label}#${chunkIndex}`,
      file: label,
      startLine,
      text: text.trim(),
      embedding: [],
    });
    offset += CHUNK_SIZE - CHUNK_OVERLAP;
    chunkIndex++;
  }
  return chunks;
}

export async function index(projectDir: string) {
  const config = loadConfig(projectDir);
  const apiKey = loadApiKey(projectDir);
  if (!apiKey) throw new Error("API key missing. Add it to rag/.env");

  console.log("[RAG] API key loaded");

  // Collect files
  const projectFiles = findFiles(config.patterns, projectDir);
  const memoryFiles = findMemoryFiles(config.memoryDir);
  const allFiles = [...projectFiles, ...memoryFiles];

  console.log(`[RAG] ${projectFiles.length} project files + ${memoryFiles.length} memory files`);

  // Chunk
  const allChunks: Chunk[] = [];
  for (const f of allFiles) {
    const label = f.startsWith(projectDir)
      ? relative(projectDir, f).replace(/\\/g, "/")
      : config.memoryDir
        ? `memory/${relative(config.memoryDir, f).replace(/\\/g, "/")}`
        : f;
    allChunks.push(...chunkFile(f, label));
  }

  console.log(`[RAG] ${allChunks.length} chunks generated`);

  if (allChunks.length === 0) {
    console.log("[RAG] No chunks to embed. Check your config patterns.");
    return;
  }

  // Embed
  let processed = 0;
  for (let i = 0; i < allChunks.length; i += BATCH_SIZE) {
    const batch = allChunks.slice(i, i + BATCH_SIZE);
    const embeddings = await embedBatch(batch.map((c) => c.text), apiKey);
    for (let j = 0; j < batch.length; j++) batch[j].embedding = embeddings[j];
    processed += batch.length;
    const pct = Math.round((processed / allChunks.length) * 100);
    process.stdout.write(`\r[RAG] Embedding... ${processed}/${allChunks.length} (${pct}%)`);
    if (i + BATCH_SIZE < allChunks.length) await new Promise((r) => setTimeout(r, 100));
  }

  console.log("\n[RAG] Embeddings complete");

  const outPath = chunksPath(projectDir);
  writeFileSync(outPath, JSON.stringify(allChunks, null, 0));
  const sizeMB = (Buffer.byteLength(JSON.stringify(allChunks)) / 1024 / 1024).toFixed(1);
  console.log(`[RAG] Saved: ${outPath} (${sizeMB} MB, ${allChunks.length} chunks)`);
}
