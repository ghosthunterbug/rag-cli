import { readFileSync, existsSync, readdirSync } from "fs";
import { resolve } from "path";

export const EMBED_MODEL = "gemini-embedding-001";
export const CHUNK_SIZE = 1200;
export const CHUNK_OVERLAP = 300;
export const BATCH_SIZE = 20;
export const TOP_K = 5;
export const MIN_SCORE = 0.55;

export interface Chunk {
  id: string;
  file: string;
  startLine: number;
  text: string;
  embedding: number[];
}

export interface RagConfig {
  patterns: string[];
  memoryDir: string;
  apiKey: string;
}

export function ragDir(projectDir: string): string {
  return resolve(projectDir, "rag");
}

export function chunksPath(projectDir: string): string {
  return resolve(ragDir(projectDir), "chunks.json");
}

export function envPath(projectDir: string): string {
  return resolve(ragDir(projectDir), ".env");
}

export function loadApiKey(projectDir: string): string {
  const ep = envPath(projectDir);
  if (!existsSync(ep)) return "";
  const raw = readFileSync(ep, "utf-8");
  const match = raw.match(/GOOGLE_AI_API_KEY=(.+)/);
  if (!match || match[1].trim().startsWith("COLLE")) return "";
  return match[1].trim();
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

export async function embedBatch(texts: string[], apiKey: string): Promise<number[][]> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:batchEmbedContents?key=${apiKey}`;
  const requests = texts.map((text) => ({
    model: `models/${EMBED_MODEL}`,
    content: { parts: [{ text }] },
    taskType: "RETRIEVAL_DOCUMENT",
  }));
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Google Embedding API error ${res.status}: ${err}`);
  }
  const data = (await res.json()) as { embeddings: { values: number[] }[] };
  return data.embeddings.map((e) => e.values);
}

export async function embedQuery(text: string, apiKey: string): Promise<number[]> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${EMBED_MODEL}:embedContent?key=${apiKey}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: `models/${EMBED_MODEL}`,
      content: { parts: [{ text }] },
      taskType: "RETRIEVAL_QUERY",
    }),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { embedding: { values: number[] } };
  return data.embedding.values;
}

/** Auto-detect project source patterns */
export function detectPatterns(projectDir: string): string[] {
  const patterns: string[] = [];
  const checks: [string, string][] = [
    ["src", "src/**/*.{ts,tsx,js,jsx}"],
    ["lib", "lib/**/*.{ts,tsx,js,jsx}"],
    ["components", "components/**/*.{ts,tsx,js,jsx}"],
    ["app", "app/**/*.{ts,tsx,js,jsx}"],
    ["pages", "pages/**/*.{ts,tsx,js,jsx}"],
    ["utils", "utils/**/*.{ts,tsx,js,jsx}"],
    ["server", "server/**/*.{ts,tsx,js,jsx}"],
    ["hooks", "hooks/**/*.{ts,tsx,js,jsx}"],
    ["services", "services/**/*.{ts,tsx,js,jsx}"],
  ];
  for (const [dir, pattern] of checks) {
    if (existsSync(resolve(projectDir, dir))) {
      patterns.push(pattern);
    }
  }
  // Fallback: if nothing detected, use broad pattern
  if (patterns.length === 0) {
    patterns.push("**/*.{ts,tsx,js,jsx,py,go,rs}");
  }
  return patterns;
}

/** Find Claude memory dir for this project */
export function findMemoryDir(projectDir: string): string {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const claudeProjects = resolve(home, ".claude", "projects");
  if (!existsSync(claudeProjects)) return "";

  // Claude uses cwd with slashes replaced by dashes
  const normalized = projectDir.replace(/[:\\\/]/g, "-").replace(/^-/, "");

  // Try exact match first
  const exact = resolve(claudeProjects, normalized, "memory");
  if (existsSync(exact)) return exact;

  // Try lowercase match
  try {
    const dirs = readdirSync(claudeProjects);
    for (const d of dirs) {
      if (d.toLowerCase().includes(normalized.toLowerCase().slice(0, 30))) {
        const candidate = resolve(claudeProjects, d, "memory");
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch {}

  return "";
}
