import { readFileSync, writeFileSync, unlinkSync, existsSync, readdirSync, statSync } from "fs";
import { resolve } from "path";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { execFile as ef } from "child_process";
import { chunksPath, cosineSimilarity } from "../shared.js";
import type { Chunk } from "../shared.js";

interface MemoryFile {
  name: string;
  path: string;
  type: string;
  description: string;
  sizeKB: number;
  chunks: number;
  content: string;
  lastModified: string;  // ISO date
  isIndexed: boolean;     // true if file has chunks in the index
}

interface Duplicate {
  fileA: string;
  fileB: string;
  similarity: number;
}

function parseMemoryFrontmatter(content: string): { type: string; description: string; name: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return { type: "unknown", description: "", name: "" };
  const fm = match[1];
  return {
    type: fm.match(/type:\s*(.+)/)?.[1]?.trim() || "unknown",
    description: fm.match(/description:\s*(.+)/)?.[1]?.trim() || "",
    name: fm.match(/name:\s*(.+)/)?.[1]?.trim() || "",
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c.toString(); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

export async function dashboard(projectDir: string) {
  const cp = chunksPath(projectDir);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const claudeProjects = resolve(home, ".claude", "projects");
  let memoryDir = "";

  if (existsSync(claudeProjects)) {
    const dirs = readdirSync(claudeProjects);
    const normalized = projectDir.replace(/[:\\/]/g, "-").replace(/^-/, "").toLowerCase();
    for (const d of dirs) {
      const candidate = resolve(claudeProjects, d, "memory");
      if (existsSync(candidate) && d.toLowerCase() === normalized) {
        memoryDir = candidate;
        break;
      }
    }
  }

  if (!memoryDir) {
    console.error("[RAG] No memory directory found for this project.");
    return;
  }

  function loadAllData() {
    const memoryFiles: MemoryFile[] = [];
    if (existsSync(memoryDir)) {
      for (const f of readdirSync(memoryDir).filter(f => f.endsWith(".md") && f !== "MEMORY.md")) {
        const fullPath = resolve(memoryDir, f);
        const content = readFileSync(fullPath, "utf-8");
        const { type, description, name } = parseMemoryFrontmatter(content);
        const stat = statSync(fullPath);
        memoryFiles.push({
          name: name || f.replace(".md", ""),
          path: f,
          type,
          description,
          sizeKB: Math.round(stat.size / 1024 * 10) / 10,
          chunks: 0,
          content,
          lastModified: stat.mtime.toISOString(),
          isIndexed: false,
        });
      }
    }

    let chunks: Chunk[] = [];
    let totalChunks = 0, totalFiles = 0, sizeMB = "0";
    const duplicates: Duplicate[] = [];

    if (existsSync(cp)) {
      chunks = JSON.parse(readFileSync(cp, "utf-8"));
      totalChunks = chunks.length;
      totalFiles = new Set(chunks.map(c => c.file)).size;
      sizeMB = (statSync(cp).size / 1024 / 1024).toFixed(1);
      for (const mf of memoryFiles) {
        mf.chunks = chunks.filter(c => c.file === `memory/${mf.path}`).length;
        mf.isIndexed = mf.chunks > 0;
      }
      const fileEmbeddings = new Map<string, number[]>();
      for (const mf of memoryFiles) {
        const fc = chunks.filter(c => c.file === `memory/${mf.path}`);
        if (fc.length === 0) continue;
        const dim = fc[0].embedding.length;
        const avg = new Array(dim).fill(0);
        for (const c of fc) for (let i = 0; i < dim; i++) avg[i] += c.embedding[i];
        for (let i = 0; i < dim; i++) avg[i] /= fc.length;
        fileEmbeddings.set(mf.path, avg);
      }
      const keys = [...fileEmbeddings.keys()];
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) {
          const vecA = fileEmbeddings.get(keys[i]);
          const vecB = fileEmbeddings.get(keys[j]);
          if (!vecA || !vecB) continue;
          const sim = cosineSimilarity(vecA, vecB);
          if (sim >= 0.75) duplicates.push({ fileA: keys[i], fileB: keys[j], similarity: Math.round(sim * 100) });
        }
      }
      duplicates.sort((a, b) => b.similarity - a.similarity);
    }

    const typeStats: Record<string, number> = {};
    for (const mf of memoryFiles) typeStats[mf.type] = (typeStats[mf.type] || 0) + 1;

    // Read MEMORY.md index
    const indexPath = resolve(memoryDir, "MEMORY.md");
    const memoryIndex = existsSync(indexPath) ? readFileSync(indexPath, "utf-8") : "";

    return {
      files: memoryFiles,
      duplicates,
      memoryIndex,
      stats: {
        totalFiles, totalChunks, sizeMB, memoryCount: memoryFiles.length, typeStats, memoryDir,
        lastIndexed: existsSync(cp) ? statSync(cp).mtime.toISOString() : null,
        notIndexedCount: memoryFiles.filter(f => !f.isIndexed).length,
      },
    };
  }

  const port = 3847;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url || "/";
    const method = req.method || "GET";

    // CORS / JSON helpers
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };

    // Safe path resolver — prevents path traversal by verifying resolved path stays inside memoryDir
    const safePath = (fname: string): string | null => {
      const resolved = resolve(memoryDir, fname);
      if (!resolved.startsWith(memoryDir + "\\") && resolved !== memoryDir) return null;
      if (!fname.endsWith(".md")) return null; // only .md files
      return resolved;
    };

    try {
      // GET /api/data — full dashboard data (re-reads every time for freshness)
      if (url === "/api/data" && method === "GET") {
        return json(loadAllData());
      }

      // GET /api/file/filename.md — full file content
      if (url.startsWith("/api/file/") && method === "GET") {
        const fname = decodeURIComponent(url.slice(10));
        const fp = safePath(fname);
        if (!fp) return json({ error: "Invalid path" }, 400);
        if (!existsSync(fp)) return json({ error: "Not found" }, 404);
        return json({ path: fname, content: readFileSync(fp, "utf-8") });
      }

      // PUT /api/file/filename.md — save file
      if (url.startsWith("/api/file/") && method === "PUT") {
        const fname = decodeURIComponent(url.slice(10));
        const fp = safePath(fname);
        if (!fp) return json({ error: "Invalid path" }, 400);
        let body: { content?: string };
        try { body = JSON.parse(await readBody(req)); } catch { return json({ error: "Invalid JSON" }, 400); }
        if (typeof body.content !== "string") return json({ error: "Missing content" }, 400);
        writeFileSync(fp, body.content, "utf-8");
        return json({ ok: true, path: fname });
      }

      // DELETE /api/file/filename.md — delete file
      if (url.startsWith("/api/file/") && method === "DELETE") {
        const fname = decodeURIComponent(url.slice(10));
        const fp = safePath(fname);
        if (!fp) return json({ error: "Invalid path" }, 400);
        if (!existsSync(fp)) return json({ error: "Not found" }, 404);
        unlinkSync(fp);
        return json({ ok: true, deleted: fname });
      }

      // GET / — serve HTML
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(getHTML());
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      json({ error: msg }, 500);
    }
  });

  server.listen(port, () => {
    console.log(`[RAG] Memory Manager: http://localhost:${port}`);
    console.log("[RAG] Press Ctrl+C to stop");
    ef("cmd", ["/c", "start", `http://localhost:${port}`], { windowsHide: true });
  });
}

function getHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RAG Memory Manager</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');
*{margin:0;padding:0;box-sizing:border-box}

/* ── Solana (default) ── */
:root,[data-theme="solana"]{--bg:#07071a;--sidebar:#0a0a24;--card:#0d0d2b;--editor:#0f0f30;--border:rgba(255,255,255,0.07);--border-active:rgba(153,69,255,0.5);--purple:#9945FF;--green:#14F195;--orange:#FF9500;--blue:#2AABEE;--red:#FF4D4D;--text:#e8e8e8;--text-dim:#999;--text-muted:#555;--hover:rgba(153,69,255,0.08);--grad-from:#9945FF;--grad-to:#14F195}

/* ── Cyberpunk ── */
[data-theme="cyberpunk"]{--bg:#0a0014;--sidebar:#0e0020;--card:#130028;--editor:#15002d;--border:rgba(255,0,255,0.1);--border-active:rgba(255,0,255,0.5);--purple:#FF00FF;--green:#00FFAA;--orange:#FFD700;--blue:#00BFFF;--red:#FF1744;--text:#f0e6ff;--text-dim:#a080c0;--text-muted:#604080;--hover:rgba(255,0,255,0.08);--grad-from:#FF00FF;--grad-to:#00FFAA}

/* ── Ocean ── */
[data-theme="ocean"]{--bg:#0a1628;--sidebar:#0d1a30;--card:#0f1f38;--editor:#112340;--border:rgba(100,180,255,0.1);--border-active:rgba(0,150,255,0.5);--purple:#0096FF;--green:#00E5A0;--orange:#FFA040;--blue:#40C4FF;--red:#FF5252;--text:#e0eaf5;--text-dim:#7ba0c4;--text-muted:#4a6888;--hover:rgba(0,150,255,0.08);--grad-from:#0096FF;--grad-to:#00E5A0}

/* ── Emerald ── */
[data-theme="emerald"]{--bg:#061210;--sidebar:#081815;--card:#0a1f1a;--editor:#0c241e;--border:rgba(0,255,150,0.08);--border-active:rgba(0,200,120,0.5);--purple:#00C878;--green:#40FFB0;--orange:#FFB340;--blue:#40D0FF;--red:#FF5050;--text:#d8f0e8;--text-dim:#70a890;--text-muted:#406858;--hover:rgba(0,200,120,0.08);--grad-from:#00C878;--grad-to:#40FFB0}

/* ── Sunset (Black & Red) ── */
[data-theme="sunset"]{--bg:#0a0a0a;--sidebar:#111111;--card:#1a1a1a;--editor:#1c1c1c;--border:rgba(255,30,30,0.1);--border-active:rgba(255,30,30,0.5);--purple:#FF1E1E;--green:#FF4444;--orange:#FF6B2B;--blue:#FF3D3D;--red:#FF0000;--text:#f0e0e0;--text-dim:#aa6666;--text-muted:#663333;--hover:rgba(255,30,30,0.08);--grad-from:#FF1E1E;--grad-to:#FF4444}

/* ── Arctic ── */
[data-theme="arctic"]{--bg:#f0f4f8;--sidebar:#e4eaf0;--card:#ffffff;--editor:#f8fafc;--border:rgba(0,0,0,0.08);--border-active:rgba(60,100,180,0.4);--purple:#3C64B4;--green:#00A870;--orange:#E08020;--blue:#2090D0;--red:#D03030;--text:#1a2a3a;--text-dim:#5a7090;--text-muted:#90a4b8;--hover:rgba(60,100,180,0.06);--grad-from:#3C64B4;--grad-to:#00A870}
body{background:var(--bg);color:var(--text);font-family:'Inter',sans-serif;height:100vh;overflow:hidden;display:flex;flex-direction:column}

/* === TOPBAR === */
.topbar{height:48px;background:var(--sidebar);border-bottom:1px solid var(--border);display:flex;align-items:center;padding:0 20px;gap:14px;flex-shrink:0;z-index:10}
.topbar .logo{font-family:'Space Grotesk',sans-serif;font-weight:700;font-size:15px;background:linear-gradient(90deg,var(--purple),var(--green));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.topbar .sep{width:1px;height:20px;background:var(--border)}
.topbar .project{color:var(--text-dim);font-size:12px;max-width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.topbar-right{margin-left:auto;display:flex;align-items:center;gap:10px}
.topbar-stat{font-size:11px;color:var(--text-muted);font-family:'JetBrains Mono',monospace}
.topbar-stat b{color:var(--green);font-weight:600}
.dot{width:6px;height:6px;border-radius:50%;background:var(--green);box-shadow:0 0 6px var(--green)}

/* === LAYOUT === */
.layout{display:flex;flex:1;overflow:hidden}

/* === SIDEBAR === */
.sidebar{width:280px;min-width:280px;background:var(--sidebar);border-right:1px solid var(--border);display:flex;flex-direction:column;overflow:hidden}
.sidebar-search{padding:12px;border-bottom:1px solid var(--border)}
.sidebar-search input{width:100%;background:rgba(255,255,255,0.04);border:1px solid var(--border);border-radius:8px;padding:8px 12px;color:var(--text);font-size:12px;outline:none;transition:border-color 0.15s}
.sidebar-search input:focus{border-color:var(--purple)}
.sidebar-search input::placeholder{color:var(--text-muted)}

.sidebar-types{padding:8px 12px;border-bottom:1px solid var(--border);display:flex;flex-wrap:wrap;gap:4px}
.type-btn{padding:3px 10px;border-radius:12px;font-size:10px;font-weight:600;cursor:pointer;border:1px solid transparent;text-transform:uppercase;letter-spacing:0.5px;transition:all 0.15s;user-select:none}
.type-btn:hover{filter:brightness(1.3)}
.type-btn.active{box-shadow:0 0 8px rgba(153,69,255,0.25)}

.sidebar-list{flex:1;overflow-y:auto;padding:4px 0}
.sidebar-list::-webkit-scrollbar{width:4px}
.sidebar-list::-webkit-scrollbar-thumb{background:var(--text-muted);border-radius:4px}

.file-item{padding:8px 14px;cursor:pointer;border-left:3px solid transparent;transition:all 0.1s;display:flex;flex-direction:column;gap:2px}
.file-item:hover{background:var(--hover)}
.file-item.active{background:rgba(153,69,255,0.1);border-left-color:var(--purple)}
.file-item .fname{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.file-item .fmeta{font-size:10px;color:var(--text-muted);display:flex;gap:8px;align-items:center}
.file-item .ftype{padding:1px 6px;border-radius:6px;font-size:9px;font-weight:700;text-transform:uppercase}

.sidebar-footer{padding:10px 14px;border-top:1px solid var(--border);font-size:10px;color:var(--text-muted)}

/* === MAIN === */
.main{flex:1;display:flex;flex-direction:column;overflow:hidden}

/* Tabs */
.tabs{display:flex;align-items:center;background:var(--sidebar);border-bottom:1px solid var(--border);min-height:36px;flex-shrink:0;overflow-x:auto}
.tab{padding:8px 16px;font-size:12px;font-weight:500;color:var(--text-dim);cursor:pointer;border-bottom:2px solid transparent;transition:all 0.15s;white-space:nowrap;display:flex;align-items:center;gap:6px}
.tab:hover{color:var(--text);background:var(--hover)}
.tab.active{color:var(--purple);border-bottom-color:var(--purple)}
.tab .tab-close{font-size:14px;opacity:0.4;padding:0 2px;border-radius:3px}
.tab .tab-close:hover{opacity:1;background:rgba(255,255,255,0.1)}

/* Content area */
.content{flex:1;overflow-y:auto;padding:0}
.content::-webkit-scrollbar{width:6px}
.content::-webkit-scrollbar-thumb{background:var(--text-muted);border-radius:4px}

/* Welcome / Overview */
.welcome{padding:32px;max-width:900px}
.welcome h2{font-family:'Space Grotesk',sans-serif;font-size:20px;font-weight:700;margin-bottom:20px;background:linear-gradient(90deg,var(--purple),var(--green));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.stats-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-bottom:28px}
.stat-box{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px;text-align:center;transition:border-color 0.2s}
.stat-box:hover{border-color:var(--border-active)}
.stat-val{font-family:'Space Grotesk',sans-serif;font-size:26px;font-weight:700;background:linear-gradient(90deg,var(--purple),var(--green));-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.stat-lbl{font-size:10px;color:var(--text-dim);text-transform:uppercase;letter-spacing:1px;margin-top:4px}
.dup-section{margin-top:24px}
.dup-section h3{font-size:14px;font-weight:600;margin-bottom:10px;color:var(--orange)}
.dup-row{display:flex;align-items:center;justify-content:space-between;background:rgba(255,149,0,0.04);border:1px solid rgba(255,149,0,0.15);border-radius:8px;padding:10px 14px;margin-bottom:6px;font-size:12px;cursor:pointer;transition:all 0.15s}
.dup-row:hover{background:rgba(255,149,0,0.08);border-color:rgba(255,149,0,0.3)}
.dup-row .dup-files{display:flex;align-items:center;gap:6px}
.dup-row .dup-vs{color:var(--orange);font-weight:600;font-size:10px}
.dup-pct{background:rgba(255,149,0,0.15);color:var(--orange);padding:2px 8px;border-radius:10px;font-size:11px;font-weight:700;font-family:'JetBrains Mono',monospace}
.no-dup{color:var(--green);font-size:12px;padding:12px;background:rgba(20,241,149,0.04);border:1px solid rgba(20,241,149,0.15);border-radius:8px;text-align:center}

/* Index view (MEMORY.md) */
.index-view{padding:24px 32px}
.index-view h3{font-size:14px;font-weight:600;margin-bottom:12px;color:var(--blue)}
.index-pre{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:18px;font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.7;white-space:pre-wrap;color:#ccc;overflow-x:auto}

/* File viewer */
.file-view{display:flex;flex-direction:column;height:100%}
.file-header{padding:16px 24px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;flex-shrink:0;background:var(--sidebar)}
.file-header .file-info h3{font-size:14px;font-weight:600}
.file-header .file-info .file-path{font-size:11px;color:var(--text-dim);font-family:'JetBrains Mono',monospace;margin-top:2px}
.file-header .file-meta{display:flex;gap:8px;align-items:center}
.file-header .meta-tag{font-size:10px;padding:3px 8px;border-radius:6px;font-weight:600;text-transform:uppercase}
.file-actions{display:flex;gap:6px}
.btn{padding:6px 14px;border-radius:8px;font-size:11px;font-weight:600;cursor:pointer;border:1px solid var(--border);transition:all 0.15s;background:transparent;color:var(--text)}
.btn:hover{border-color:var(--border-active);background:var(--hover)}
.btn-primary{background:rgba(153,69,255,0.15);border-color:rgba(153,69,255,0.3);color:var(--purple)}
.btn-primary:hover{background:rgba(153,69,255,0.25)}
.btn-danger{color:var(--red);border-color:rgba(255,77,77,0.2)}
.btn-danger:hover{background:rgba(255,77,77,0.1);border-color:rgba(255,77,77,0.4)}
.btn-save{background:rgba(20,241,149,0.15);border-color:rgba(20,241,149,0.3);color:var(--green)}
.btn-save:hover{background:rgba(20,241,149,0.25)}

.file-content{flex:1;overflow-y:auto;padding:20px 24px}
.file-pre{font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.7;white-space:pre-wrap;color:#ccc}
.file-editor{width:100%;height:100%;background:var(--editor);color:var(--text);font-family:'JetBrains Mono',monospace;font-size:12px;line-height:1.7;border:none;outline:none;resize:none;padding:20px 24px}

/* Compare view */
.compare{display:flex;height:100%}
.compare-pane{flex:1;display:flex;flex-direction:column;overflow:hidden}
.compare-pane+.compare-pane{border-left:1px solid var(--border)}
.compare-header{padding:10px 16px;background:var(--sidebar);border-bottom:1px solid var(--border);font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between}
.compare-body{flex:1;overflow-y:auto;padding:16px;font-family:'JetBrains Mono',monospace;font-size:11px;line-height:1.6;white-space:pre-wrap;color:#ccc}

/* Toast */
.toast{position:fixed;bottom:20px;right:20px;padding:10px 18px;border-radius:10px;font-size:12px;font-weight:600;z-index:200;opacity:0;transform:translateY(10px);transition:all 0.3s;pointer-events:none}
.toast.show{opacity:1;transform:translateY(0)}
.toast.success{background:rgba(20,241,149,0.15);border:1px solid rgba(20,241,149,0.3);color:var(--green)}
.toast.error{background:rgba(255,77,77,0.15);border:1px solid rgba(255,77,77,0.3);color:var(--red)}

/* Confirm dialog */
.confirm-bg{display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(4px);z-index:150;justify-content:center;align-items:center}
.confirm-bg.show{display:flex}
.confirm-box{background:var(--card);border:1px solid var(--border-active);border-radius:14px;padding:24px;width:380px;text-align:center}
.confirm-box h3{font-size:15px;margin-bottom:8px}
.confirm-box p{font-size:12px;color:var(--text-dim);margin-bottom:18px}
.confirm-box .confirm-actions{display:flex;gap:8px;justify-content:center}

/* Activity timeline */
.activity{margin-top:24px}
.activity h3{font-size:14px;font-weight:600;margin-bottom:12px;color:var(--blue)}
.activity-list{display:flex;flex-direction:column;gap:4px}
.activity-item{display:flex;align-items:center;gap:12px;padding:8px 14px;border-radius:8px;font-size:12px;background:var(--card);border:1px solid var(--border);transition:all 0.15s;cursor:pointer}
.activity-item:hover{border-color:var(--border-active);background:var(--hover)}
.activity-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0}
.activity-dot.indexed{background:var(--green);box-shadow:0 0 6px var(--green)}
.activity-dot.pending{background:var(--orange);box-shadow:0 0 6px var(--orange)}
.activity-name{font-weight:600;flex:1}
.activity-time{color:var(--text-dim);font-size:11px;font-family:'JetBrains Mono',monospace}
.activity-status{font-size:9px;padding:2px 8px;border-radius:6px;font-weight:700;text-transform:uppercase}
.status-indexed{background:rgba(20,241,149,0.12);color:var(--green)}
.status-pending{background:rgba(255,149,0,0.12);color:var(--orange)}

/* Sidebar badge */
.idx-badge{font-size:8px;padding:1px 5px;border-radius:4px;font-weight:700;margin-left:4px}

/* Theme switcher */
.theme-switcher{display:flex;align-items:center;gap:4px;margin-right:6px}
.theme-dot{width:16px;height:16px;border-radius:50%;cursor:pointer;border:2px solid transparent;transition:all 0.2s;position:relative}
.theme-dot:hover{transform:scale(1.25)}
.theme-dot.active{border-color:var(--text);box-shadow:0 0 8px var(--purple)}
.theme-dot[data-t="solana"]{background:linear-gradient(135deg,#9945FF,#14F195)}
.theme-dot[data-t="cyberpunk"]{background:linear-gradient(135deg,#FF00FF,#00FFAA)}
.theme-dot[data-t="ocean"]{background:linear-gradient(135deg,#0096FF,#00E5A0)}
.theme-dot[data-t="emerald"]{background:linear-gradient(135deg,#00C878,#40FFB0)}
.theme-dot[data-t="sunset"]{background:linear-gradient(135deg,#FF1E1E,#0a0a0a)}
.theme-dot[data-t="arctic"]{background:linear-gradient(135deg,#3C64B4,#90c0e0)}
</style>
</head>
<body>

<div class="topbar">
  <span class="logo">RAG Memory Manager</span>
  <span class="sep"></span>
  <span class="project" id="project-path">Loading...</span>
  <div class="topbar-right">
    <div class="theme-switcher" id="theme-switcher">
      <div class="theme-dot active" data-t="solana" title="Solana"></div>
      <div class="theme-dot" data-t="cyberpunk" title="Cyberpunk"></div>
      <div class="theme-dot" data-t="ocean" title="Ocean"></div>
      <div class="theme-dot" data-t="emerald" title="Emerald"></div>
      <div class="theme-dot" data-t="sunset" title="Sunset"></div>
      <div class="theme-dot" data-t="arctic" title="Arctic (Light)"></div>
    </div>
    <span class="sep"></span>
    <span class="topbar-stat"><b id="t-mem">0</b> memories</span>
    <span class="topbar-stat"><b id="t-chunks">0</b> chunks</span>
    <span class="topbar-stat"><b id="t-size">0</b> MB</span>
    <span class="dot"></span>
  </div>
</div>

<div class="layout">
  <div class="sidebar">
    <div class="sidebar-search"><input id="search" type="text" placeholder="Search files..."></div>
    <div class="sidebar-types" id="types"></div>
    <div class="sidebar-list" id="file-list"></div>
    <div class="sidebar-footer" id="sidebar-footer">Loading...</div>
  </div>
  <div class="main">
    <div class="tabs" id="tabs"></div>
    <div class="content" id="content"></div>
  </div>
</div>

<div class="toast" id="toast"></div>
<div class="confirm-bg" id="confirm-bg">
  <div class="confirm-box">
    <h3 id="confirm-title">Delete file?</h3>
    <p id="confirm-msg"></p>
    <div class="confirm-actions">
      <button class="btn" id="confirm-cancel">Cancel</button>
      <button class="btn btn-danger" id="confirm-ok">Delete</button>
    </div>
  </div>
</div>

<script>
// ── Theme system ──
var THEMES = ["solana","cyberpunk","ocean","emerald","sunset","arctic"];
var THEME_COLORS = {
  solana:    {user:"#14F195",feedback:"#FF9500",project:"#9945FF",reference:"#2AABEE",unknown:"#666"},
  cyberpunk: {user:"#00FFAA",feedback:"#FFD700",project:"#FF00FF",reference:"#00BFFF",unknown:"#888"},
  ocean:     {user:"#00E5A0",feedback:"#FFA040",project:"#0096FF",reference:"#40C4FF",unknown:"#7ba0c4"},
  emerald:   {user:"#40FFB0",feedback:"#FFB340",project:"#00C878",reference:"#40D0FF",unknown:"#70a890"},
  sunset:    {user:"#FF4444",feedback:"#FF6B2B",project:"#FF1E1E",reference:"#FF3D3D",unknown:"#aa6666"},
  arctic:    {user:"#00A870",feedback:"#E08020",project:"#3C64B4",reference:"#2090D0",unknown:"#5a7090"}
};
var currentTheme = localStorage.getItem("rag-theme") || "solana";

function applyTheme(name) {
  currentTheme = name;
  document.documentElement.setAttribute("data-theme", name);
  localStorage.setItem("rag-theme", name);
  TC = THEME_COLORS[name] || THEME_COLORS.solana;
  document.querySelectorAll(".theme-dot").forEach(function(d) {
    d.classList.toggle("active", d.getAttribute("data-t") === name);
  });
  // Re-render sidebar if data loaded (to update type badge colors)
  if (D) { renderSidebar(); renderContent(); }
}

// Init theme before first paint
applyTheme(currentTheme);

// Click handlers for theme dots
document.getElementById("theme-switcher").addEventListener("click", function(e) {
  var dot = e.target.closest(".theme-dot");
  if (dot) applyTheme(dot.getAttribute("data-t"));
});

var TC = THEME_COLORS[currentTheme] || THEME_COLORS.solana;
var D = null;
var activeFilter = "all";
var openTabs = []; // [{id, label, type}]  type: "overview"|"file"|"compare"|"index"
var activeTab = null;
var editMode = false;
var pendingDelete = null;

// ── Fetch data ──
function loadData() {
  return fetch("/api/data").then(function(r) { return r.json(); }).then(function(data) {
    D = data;
    renderSidebar();
    renderTabs();
    if (!activeTab) openTab({id:"overview",label:"Overview",type:"overview"});
  });
}

// ── Toast ──
function toast(msg, type) {
  var t = document.getElementById("toast");
  t.textContent = msg;
  t.className = "toast " + (type || "success") + " show";
  setTimeout(function() { t.classList.remove("show"); }, 2500);
}

// ── Confirm dialog ──
function confirmAction(title, msg) {
  return new Promise(function(resolve) {
    document.getElementById("confirm-title").textContent = title;
    document.getElementById("confirm-msg").textContent = msg;
    document.getElementById("confirm-bg").classList.add("show");
    document.getElementById("confirm-ok").onclick = function() {
      document.getElementById("confirm-bg").classList.remove("show");
      resolve(true);
    };
    document.getElementById("confirm-cancel").onclick = function() {
      document.getElementById("confirm-bg").classList.remove("show");
      resolve(false);
    };
  });
}

// ── Sidebar ──
function renderSidebar() {
  // Stats
  document.getElementById("project-path").textContent = D.stats.memoryDir;
  document.getElementById("t-mem").textContent = D.stats.memoryCount;
  document.getElementById("t-chunks").textContent = D.stats.totalChunks;
  document.getElementById("t-size").textContent = D.stats.sizeMB;
  document.getElementById("sidebar-footer").textContent = D.stats.totalFiles + " indexed files | " + D.stats.totalChunks + " chunks | " + D.stats.sizeMB + " MB";

  // Types
  var tg = document.getElementById("types");
  tg.innerHTML = "";
  var allBtn = el("div","type-btn active");
  allBtn.style.cssText = "background:rgba(255,255,255,0.06);color:#fff";
  allBtn.textContent = "All";
  allBtn.setAttribute("data-f","all");
  allBtn.addEventListener("click", function() { setFilter("all"); });
  tg.appendChild(allBtn);

  Object.keys(D.stats.typeStats).forEach(function(t) {
    var b = el("div","type-btn");
    var c = TC[t] || "#666";
    b.style.cssText = "background:"+c+"18;color:"+c;
    b.textContent = t + " " + D.stats.typeStats[t];
    b.setAttribute("data-f", t);
    b.addEventListener("click", function() { setFilter(t); });
    tg.appendChild(b);
  });

  // Index tab button
  var idxBtn = el("div","type-btn");
  idxBtn.style.cssText = "background:rgba(42,171,238,0.12);color:#2AABEE";
  idxBtn.textContent = "INDEX";
  idxBtn.addEventListener("click", function() {
    openTab({id:"index",label:"MEMORY.md",type:"index"});
  });
  tg.appendChild(idxBtn);

  renderFileList();
}

function setFilter(f) {
  activeFilter = f;
  document.querySelectorAll(".type-btn").forEach(function(b) {
    b.classList.toggle("active", b.getAttribute("data-f") === f);
  });
  renderFileList();
}

function renderFileList() {
  var list = document.getElementById("file-list");
  list.innerHTML = "";
  var q = (document.getElementById("search").value || "").toLowerCase();
  var files = D.files;
  if (activeFilter !== "all") files = files.filter(function(f) { return f.type === activeFilter; });
  if (q) files = files.filter(function(f) {
    return f.name.toLowerCase().indexOf(q) >= 0 || f.description.toLowerCase().indexOf(q) >= 0 || f.path.toLowerCase().indexOf(q) >= 0;
  });

  files.forEach(function(f) {
    var item = el("div","file-item");
    if (activeTab && activeTab.id === "file:" + f.path) item.classList.add("active");
    var c = TC[f.type] || "#666";
    var name = el("div","fname"); name.textContent = f.name;
    var meta = el("div","fmeta");
    var tp = el("span","ftype"); tp.style.cssText = "background:"+c+"1a;color:"+c; tp.textContent = f.type;
    var sz = el("span",""); sz.textContent = f.sizeKB + " KB";
    var ch = el("span",""); ch.textContent = f.chunks + " chunks";
    meta.appendChild(tp); meta.appendChild(sz); meta.appendChild(ch);
    if (!f.isIndexed) {
      var badge = el("span","idx-badge"); badge.style.cssText = "background:rgba(255,149,0,0.15);color:var(--orange)"; badge.textContent = "NEW";
      meta.appendChild(badge);
    }
    item.appendChild(name); item.appendChild(meta);
    item.addEventListener("click", function() {
      openTab({id:"file:"+f.path, label:f.name, type:"file", path:f.path});
    });
    list.appendChild(item);
  });
}

document.getElementById("search").addEventListener("input", renderFileList);

// ── Tabs ──
function openTab(tab) {
  var exists = openTabs.find(function(t) { return t.id === tab.id; });
  if (!exists) { openTabs.push(tab); }
  activeTab = tab;
  editMode = false;
  renderTabs();
  renderContent();
  renderFileList(); // update active highlight
}

function closeTab(tabId) {
  openTabs = openTabs.filter(function(t) { return t.id !== tabId; });
  if (activeTab && activeTab.id === tabId) {
    activeTab = openTabs.length > 0 ? openTabs[openTabs.length - 1] : null;
  }
  renderTabs();
  if (activeTab) renderContent(); else document.getElementById("content").innerHTML = "";
  renderFileList();
}

function renderTabs() {
  var bar = document.getElementById("tabs");
  bar.innerHTML = "";
  openTabs.forEach(function(t) {
    var tab = el("div","tab" + (activeTab && activeTab.id === t.id ? " active" : ""));
    tab.textContent = t.label;
    tab.addEventListener("click", function(e) {
      if (e.target.classList.contains("tab-close")) return;
      activeTab = t; editMode = false; renderTabs(); renderContent(); renderFileList();
    });
    if (t.id !== "overview") {
      var x = el("span","tab-close"); x.textContent = "x";
      x.addEventListener("click", function(e) { e.stopPropagation(); closeTab(t.id); });
      tab.appendChild(x);
    }
    bar.appendChild(tab);
  });
}

// ── Content rendering ──
function renderContent() {
  var box = document.getElementById("content");
  box.innerHTML = "";
  if (!activeTab) return;

  if (activeTab.type === "overview") renderOverview(box);
  else if (activeTab.type === "file") renderFile(box, activeTab.path);
  else if (activeTab.type === "compare") renderCompare(box, activeTab.fileA, activeTab.fileB);
  else if (activeTab.type === "index") renderIndex(box);
}

function renderOverview(box) {
  var w = el("div","welcome");
  var h = el("h2",""); h.textContent = "Memory Overview";
  w.appendChild(h);

  // Stats
  var sg = el("div","stats-row");
  [[D.stats.memoryCount,"Memory Files"],[D.stats.totalFiles,"Indexed Files"],[D.stats.totalChunks,"Chunks"],[D.stats.sizeMB+" MB","Index Size"],[D.duplicates.length,"Duplicates"]].forEach(function(s) {
    var c = el("div","stat-box");
    var v = el("div","stat-val"); v.textContent = s[0];
    var l = el("div","stat-lbl"); l.textContent = s[1];
    c.appendChild(v); c.appendChild(l); sg.appendChild(c);
  });
  w.appendChild(sg);

  // Type breakdown
  var typeInfo = el("div",""); typeInfo.style.cssText = "margin-bottom:24px";
  Object.keys(D.stats.typeStats).forEach(function(t) {
    var n = D.stats.typeStats[t];
    var pct = Math.round(n / D.stats.memoryCount * 100);
    var c = TC[t] || "#666";
    var row = el("div",""); row.style.cssText = "display:flex;align-items:center;gap:10px;margin-bottom:6px";
    var lbl = el("span",""); lbl.style.cssText = "width:80px;font-size:12px;font-weight:600;color:"+c; lbl.textContent = t;
    var barBg = el("div",""); barBg.style.cssText = "flex:1;height:6px;background:var(--border);border-radius:3px;overflow:hidden";
    var barFill = el("div",""); barFill.style.cssText = "height:100%;width:"+pct+"%;background:"+c+";border-radius:3px;transition:width 0.5s";
    barBg.appendChild(barFill);
    var cnt = el("span",""); cnt.style.cssText = "width:50px;font-size:11px;color:var(--text-dim);text-align:right"; cnt.textContent = n + " (" + pct + "%)";
    row.appendChild(lbl); row.appendChild(barBg); row.appendChild(cnt);
    typeInfo.appendChild(row);
  });
  w.appendChild(typeInfo);

  // Duplicates
  var ds = el("div","dup-section");
  var dhRow = el("div",""); dhRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;margin-bottom:10px";
  var dh = el("h3",""); dh.textContent = "Similar Files (>75% cosine similarity)";
  var dupCount = el("span",""); dupCount.style.cssText = "font-size:11px;color:var(--text-dim);margin-left:8px";
  dupCount.textContent = "(" + D.duplicates.length + ")";
  dh.appendChild(dupCount);
  dhRow.appendChild(dh);

  if (D.duplicates.length > 0) {
    var toggleBtns = el("div",""); toggleBtns.style.cssText = "display:flex;gap:6px";
    var showAllBtn = el("button","btn"); showAllBtn.textContent = "Show All"; showAllBtn.style.fontSize = "10px";
    var hideAllBtn = el("button","btn"); hideAllBtn.textContent = "Hide All"; hideAllBtn.style.fontSize = "10px";
    toggleBtns.appendChild(showAllBtn); toggleBtns.appendChild(hideAllBtn);
    dhRow.appendChild(toggleBtns);
  }
  ds.appendChild(dhRow);

  var dupList = el("div",""); dupList.id = "dup-list";
  if (D.duplicates.length === 0) {
    var nd = el("div","no-dup"); nd.textContent = "No duplicates detected"; dupList.appendChild(nd);
  } else {
    D.duplicates.forEach(function(d, i) {
      var row = el("div","dup-row");
      if (i >= 5) row.style.display = "none";
      row.setAttribute("data-dup", "1");
      var files = el("div","dup-files");
      var a = el("span",""); a.textContent = d.fileA; a.style.fontWeight = "600";
      var vs = el("span","dup-vs"); vs.textContent = "VS";
      var b = el("span",""); b.textContent = d.fileB; b.style.fontWeight = "600";
      files.appendChild(a); files.appendChild(vs); files.appendChild(b);
      var pct = el("span","dup-pct"); pct.textContent = d.similarity + "%";
      row.appendChild(files); row.appendChild(pct);
      row.addEventListener("click", function() {
        openTab({id:"compare:"+d.fileA+":"+d.fileB, label:d.fileA+" vs "+d.fileB, type:"compare", fileA:d.fileA, fileB:d.fileB});
      });
      dupList.appendChild(row);
    });

    showAllBtn.addEventListener("click", function() {
      dupList.querySelectorAll("[data-dup]").forEach(function(r) { r.style.display = ""; });
      toast("Showing all " + D.duplicates.length + " similar pairs");
    });
    hideAllBtn.addEventListener("click", function() {
      var rows = dupList.querySelectorAll("[data-dup]");
      rows.forEach(function(r, i) { r.style.display = i >= 5 ? "none" : ""; });
      toast("Showing top 5 similar pairs");
    });
  }
  ds.appendChild(dupList);
  w.appendChild(ds);

  // Recent Activity — files sorted by last modified
  var act = el("div","activity");
  var ah = el("h3","");
  ah.textContent = "Recent Activity";
  if (D.stats.lastIndexed) {
    var idxInfo = el("span",""); idxInfo.style.cssText = "font-size:11px;font-weight:400;color:var(--text-dim);margin-left:10px";
    idxInfo.textContent = "Last indexed: " + timeAgo(D.stats.lastIndexed);
    ah.appendChild(idxInfo);
  }
  act.appendChild(ah);

  if (D.stats.notIndexedCount > 0) {
    var warn = el("div",""); warn.style.cssText = "background:rgba(255,149,0,0.08);border:1px solid rgba(255,149,0,0.2);border-radius:8px;padding:10px 14px;margin-bottom:10px;font-size:12px;color:var(--orange);display:flex;align-items:center;gap:8px";
    warn.textContent = D.stats.notIndexedCount + " file(s) not indexed — run 'rag index' to update";
    act.appendChild(warn);
  }

  var al = el("div","activity-list");
  var sorted = D.files.slice().sort(function(a,b) { return new Date(b.lastModified) - new Date(a.lastModified); });
  sorted.slice(0, 15).forEach(function(f) {
    var item = el("div","activity-item");
    var dot = el("div","activity-dot " + (f.isIndexed ? "indexed" : "pending"));
    var nm = el("span","activity-name"); nm.textContent = f.name;
    var status = el("span","activity-status " + (f.isIndexed ? "status-indexed" : "status-pending"));
    status.textContent = f.isIndexed ? "indexed" : "not indexed";
    var time = el("span","activity-time"); time.textContent = timeAgo(f.lastModified);
    item.appendChild(dot); item.appendChild(nm); item.appendChild(status); item.appendChild(time);
    item.addEventListener("click", function() {
      openTab({id:"file:"+f.path, label:f.name, type:"file", path:f.path});
    });
    al.appendChild(item);
  });
  act.appendChild(al);
  w.appendChild(act);

  box.appendChild(w);
}

function timeAgo(iso) {
  var diff = Date.now() - new Date(iso).getTime();
  var s = Math.floor(diff / 1000);
  if (s < 60) return "just now";
  var m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  var h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  var d = Math.floor(h / 24);
  if (d < 7) return d + "d ago";
  return new Date(iso).toLocaleDateString();
}

function renderFile(box, path) {
  var f = D.files.find(function(x) { return x.path === path; });
  if (!f) { box.textContent = "File not found"; return; }
  var c = TC[f.type] || "#666";

  var view = el("div","file-view");

  // Header
  var hdr = el("div","file-header");
  var info = el("div","file-info");
  var h3 = el("h3",""); h3.textContent = f.name;
  var fp = el("div","file-path"); fp.textContent = f.path;
  info.appendChild(h3); info.appendChild(fp);

  var meta = el("div","file-meta");
  var tag = el("span","meta-tag"); tag.style.cssText = "background:"+c+"1a;color:"+c; tag.textContent = f.type;
  var sz = el("span",""); sz.style.cssText = "font-size:11px;color:var(--text-dim)"; sz.textContent = f.sizeKB + " KB | " + f.chunks + " chunks";
  meta.appendChild(tag); meta.appendChild(sz);

  var actions = el("div","file-actions");
  var editBtn = el("button","btn btn-primary"); editBtn.textContent = editMode ? "View" : "Edit";
  editBtn.addEventListener("click", function() { editMode = !editMode; renderContent(); });
  var delBtn = el("button","btn btn-danger"); delBtn.textContent = "Delete";
  delBtn.addEventListener("click", function() { deleteFile(f.path); });
  actions.appendChild(editBtn); actions.appendChild(delBtn);

  hdr.appendChild(info); hdr.appendChild(meta); hdr.appendChild(actions);
  view.appendChild(hdr);

  if (editMode) {
    // Editor
    var editor = el("textarea","file-editor");
    editor.value = f.content;
    editor.id = "editor-area";

    var saveBar = el("div",""); saveBar.style.cssText = "padding:10px 24px;border-top:1px solid var(--border);display:flex;gap:8px;justify-content:flex-end;flex-shrink:0;background:var(--sidebar)";
    var saveBtn = el("button","btn btn-save"); saveBtn.textContent = "Save";
    saveBtn.addEventListener("click", function() { saveFile(f.path); });
    var cancelBtn = el("button","btn"); cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", function() { editMode = false; renderContent(); });
    saveBar.appendChild(cancelBtn); saveBar.appendChild(saveBtn);

    view.appendChild(editor);
    view.appendChild(saveBar);
  } else {
    // Read view
    var body = el("div","file-content");
    var pre = el("pre","file-pre"); pre.textContent = f.content;
    body.appendChild(pre);
    view.appendChild(body);
  }

  box.appendChild(view);
}

function renderCompare(box, fileA, fileB) {
  var fA = D.files.find(function(x) { return x.path === fileA; });
  var fB = D.files.find(function(x) { return x.path === fileB; });
  if (!fA || !fB) { box.textContent = "Files not found"; return; }

  var cmp = el("div","compare");

  [fA, fB].forEach(function(f) {
    var pane = el("div","compare-pane");
    var hdr = el("div","compare-header");
    var nm = el("span",""); nm.textContent = f.name + " (" + f.path + ")";
    var c = TC[f.type] || "#666";
    var tag = el("span","meta-tag"); tag.style.cssText = "background:"+c+"1a;color:"+c+";font-size:10px"; tag.textContent = f.type;
    hdr.appendChild(nm); hdr.appendChild(tag);
    var body = el("div","compare-body"); body.textContent = f.content;
    pane.appendChild(hdr); pane.appendChild(body);
    cmp.appendChild(pane);
  });

  box.appendChild(cmp);
}

function renderIndex(box) {
  var iv = el("div","index-view");
  var h = el("h3",""); h.textContent = "MEMORY.md — Master Index";
  var pre = el("pre","index-pre"); pre.textContent = D.memoryIndex || "(empty)";
  iv.appendChild(h); iv.appendChild(pre);
  box.appendChild(iv);
}

// ── API calls ──
function saveFile(path) {
  var content = document.getElementById("editor-area").value;
  fetch("/api/file/" + encodeURIComponent(path), {
    method: "PUT",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({content: content})
  }).then(function(r) { return r.json(); }).then(function(res) {
    if (res.ok) {
      toast("Saved " + path);
      editMode = false;
      // Refresh data
      loadData().then(function() {
        openTab({id:"file:"+path, label: D.files.find(function(f){return f.path===path;})?.name || path, type:"file", path:path});
      });
    } else {
      toast("Error: " + res.error, "error");
    }
  }).catch(function(e) { toast("Save failed: " + e.message, "error"); });
}

function deleteFile(path) {
  confirmAction("Delete " + path + "?", "This will permanently delete this memory file. This cannot be undone.").then(function(ok) {
    if (!ok) return;
    fetch("/api/file/" + encodeURIComponent(path), {method:"DELETE"})
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.ok) {
          toast("Deleted " + path);
          closeTab("file:" + path);
          loadData();
        } else {
          toast("Error: " + res.error, "error");
        }
      }).catch(function(e) { toast("Delete failed: " + e.message, "error"); });
  });
}

// ── Helpers ──
function el(tag, cls) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

// ── Keyboard shortcuts ──
document.addEventListener("keydown", function(e) {
  if (e.ctrlKey && e.key === "s") {
    e.preventDefault();
    if (editMode && activeTab && activeTab.type === "file") saveFile(activeTab.path);
  }
  if (e.key === "Escape") {
    if (editMode) { editMode = false; renderContent(); }
  }
});

// ── Init ──
loadData();
</script>
</body>
</html>`;
}
