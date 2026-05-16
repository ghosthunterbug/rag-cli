import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve } from "path";

export async function installHooks(projectDir: string) {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const settingsPath = resolve(home, ".claude", "settings.json");

  if (!existsSync(settingsPath)) {
    throw new Error(`Claude Code settings not found at ${settingsPath}`);
  }

  const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));

  // Paths to hook scripts (they use rag CLI internally)
  const ragHookDir = resolve(projectDir, "rag");
  const hookScript = resolve(ragHookDir, "hook.ts");
  const reindexScript = resolve(ragHookDir, "reindex-hook.ts");

  // Generate lightweight hook scripts if they don't exist
  if (!existsSync(hookScript)) {
    generateHookScript(hookScript, projectDir);
  }
  if (!existsSync(reindexScript)) {
    generateReindexScript(reindexScript, projectDir);
  }

  // Add hooks to settings
  if (!settings.hooks) settings.hooks = {};

  // UserPromptSubmit hook
  const promptHookCmd = `npx tsx ${hookScript.replace(/\\/g, "/")}`;
  if (!settings.hooks.UserPromptSubmit) {
    settings.hooks.UserPromptSubmit = [];
  }
  // Check by exact script path (not just "rag") — supports multi-project
  const hookScriptNorm = hookScript.replace(/\\/g, "/");
  const hasPromptHook = settings.hooks.UserPromptSubmit.some(
    (h: any) => h.hooks?.some((hh: any) => hh.command?.includes(hookScriptNorm))
  );
  if (!hasPromptHook) {
    settings.hooks.UserPromptSubmit.push({
      matcher: "*",
      hooks: [{
        type: "command",
        command: promptHookCmd,
        timeout: 10,
      }],
    });
  }

  // PostToolUse hook
  const reindexHookCmd = `npx tsx ${reindexScript.replace(/\\/g, "/")}`;
  if (!settings.hooks.PostToolUse) {
    settings.hooks.PostToolUse = [];
  }
  // Check by exact script path (not just "rag") — supports multi-project
  const reindexScriptNorm = reindexScript.replace(/\\/g, "/");
  const hasReindexHook = settings.hooks.PostToolUse.some(
    (h: any) => h.hooks?.some((hh: any) => hh.command?.includes(reindexScriptNorm))
  );
  if (!hasReindexHook) {
    settings.hooks.PostToolUse.push({
      matcher: "Edit|Write",
      hooks: [{
        type: "command",
        command: reindexHookCmd,
        timeout: 15,
      }],
    });
  }

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  console.log("[RAG] Hooks installed in", settingsPath);
  console.log("[RAG] - UserPromptSubmit → auto-inject context");
  console.log("[RAG] - PostToolUse (Edit|Write) → auto-reindex");
}

function generateHookScript(path: string, projectDir: string) {
  const script = `#!/usr/bin/env npx tsx
import { readFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { execFile } from "child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, ".env");
const CHUNKS_PATH = resolve(__dirname, "chunks.json");
const EMBED_MODEL = "gemini-embedding-001";
const TOP_K = 3;
const MIN_SCORE = 0.55;
const MIN_QUERY_LENGTH = 10;

function notify(title: string, message: string, type: "success" | "error" | "info" = "info") {
  const icon = type === "success" ? "[OK]" : type === "error" ? "[ERR]" : "[i]";
  const safeTitle = \`\${icon} \${title}\`.replace(/'/g, "''");
  const safeMsg = message.replace(/'/g, "''");
  const psScript = [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null;",
    "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument;",
    \`$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">\${safeTitle}</text><text id="2">\${safeMsg}</text></binding></visual></toast>');\`,
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml;",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('RAG').Show($toast);",
  ].join(" ");
  execFile("powershell", ["-NoProfile", "-Command", psScript], { windowsHide: true });
}

function loadApiKey(): string {
  if (!existsSync(ENV_PATH)) return "";
  const raw = readFileSync(ENV_PATH, "utf-8");
  const match = raw.match(/GOOGLE_AI_API_KEY=(.+)/);
  if (!match || match[1].trim().startsWith("COLLE")) return "";
  return match[1].trim();
}

interface Chunk { id: string; file: string; startLine: number; text: string; embedding: number[]; }

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; normA += a[i]*a[i]; normB += b[i]*b[i]; }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function embedQuery(text: string, apiKey: string): Promise<number[]> {
  const url = \`https://generativelanguage.googleapis.com/v1beta/models/\${EMBED_MODEL}:embedContent?key=\${apiKey}\`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: \`models/\${EMBED_MODEL}\`, content: { parts: [{ text }] }, taskType: "RETRIEVAL_QUERY" }),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { embedding: { values: number[] } };
  return data.embedding.values;
}

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;

  let userPrompt = "", cwd = "";
  try { const p = JSON.parse(input); userPrompt = p.prompt || p.message || ""; cwd = p.cwd || ""; }
  catch { userPrompt = input.trim(); }

  const PROJECT_DIR = resolve(__dirname, "..").toLowerCase().replace(/\\//g, "\\\\");
  const normalizedCwd = cwd.toLowerCase().replace(/\\//g, "\\\\");
  if (cwd && !normalizedCwd.startsWith(PROJECT_DIR)) return;

  if (userPrompt.length < MIN_QUERY_LENGTH || userPrompt.startsWith("/") || !existsSync(CHUNKS_PATH)) return;

  const apiKey = loadApiKey();
  if (!apiKey) { notify("RAG", "API key missing in rag/.env", "error"); return; }

  const chunks: Chunk[] = JSON.parse(readFileSync(CHUNKS_PATH, "utf-8"));
  const queryEmbedding = await embedQuery(userPrompt, apiKey);
  if (queryEmbedding.length === 0) { notify("RAG", "Google Embedding API error", "error"); return; }

  const scored = chunks
    .map((c) => ({ ...c, score: cosineSimilarity(queryEmbedding, c.embedding) }))
    .filter((c) => c.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);

  if (scored.length === 0) { notify("RAG", "No relevant chunks (score < 55%)", "info"); return; }

  const topFile = scored[0].file.split("/").pop() || scored[0].file;
  const topScore = (scored[0].score * 100).toFixed(0);
  notify("RAG Active", \`\${scored.length} chunks injected | Top: \${topFile} (\${topScore}%)\`, "success");

  const lines = [\`<rag-context>\`, \`RAG auto-retrieval (top \${scored.length} chunks):\`, \`\`];
  for (const r of scored) {
    lines.push(\`-- \${r.file}:\${r.startLine} (\${(r.score * 100).toFixed(1)}%) --\`);
    lines.push(r.text.length > 500 ? r.text.slice(0, 500) + "..." : r.text);
    lines.push("");
  }
  lines.push(\`</rag-context>\`);
  process.stdout.write(lines.join("\\n"));
}

main().catch(() => {});
`;
  writeFileSync(path, script);
  console.log("[RAG] Generated hook script:", path);
}

function generateReindexScript(path: string, projectDir: string) {
  const script = `#!/usr/bin/env npx tsx
import { execFile as _execFile } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { existsSync, statSync } from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHUNKS_PATH = resolve(__dirname, "chunks.json");
const DEBOUNCE_SEC = 60;

const WATCHED = [/memory[\\/\\\\]/i, /lib[\\/\\\\]/i, /components[\\/\\\\]/i, /app[\\/\\\\]api[\\/\\\\]/i, /src[\\/\\\\]/i, /CLAUDE\\.md/i];

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;

  let filePath = "", cwd = "";
  try { const p = JSON.parse(input); filePath = p.tool_input?.file_path || p.file_path || ""; cwd = p.cwd || ""; }
  catch { return; }

  if (!filePath) return;

  const PROJECT_DIR = resolve(__dirname, "..").toLowerCase().replace(/\\//g, "\\\\");
  const normalizedCwd = cwd.toLowerCase().replace(/\\//g, "\\\\");
  if (cwd && !normalizedCwd.startsWith(PROJECT_DIR)) return;

  if (!WATCHED.some((p) => p.test(filePath))) return;

  if (existsSync(CHUNKS_PATH)) {
    const ageSec = (Date.now() - statSync(CHUNKS_PATH).mtimeMs) / 1000;
    if (ageSec < DEBOUNCE_SEC) return;
  }

  const child = _execFile("rag", ["index"], { cwd: resolve(__dirname, ".."), detached: true, stdio: "ignore", shell: true });
  child.unref();
  process.stdout.write(\`[RAG] Re-indexing triggered (\${filePath})\\n\`);
}

main().catch(() => {});
`;
  writeFileSync(path, script);
  console.log("[RAG] Generated reindex script:", path);
}
