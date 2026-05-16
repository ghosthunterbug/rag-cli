import { existsSync, mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";
import { detectPatterns, findMemoryDir, ragDir } from "../shared.js";

export async function init(projectDir: string) {
  const dir = ragDir(projectDir);

  if (existsSync(resolve(dir, "chunks.json"))) {
    console.log("[RAG] Already initialized. Run 'rag index' to re-index.");
    return;
  }

  // Create rag/ directory
  mkdirSync(dir, { recursive: true });

  // .gitignore
  writeFileSync(resolve(dir, ".gitignore"), ".env\nchunks.json\n");

  // .env template (don't overwrite if exists — protects the API key)
  const envPath = resolve(dir, ".env");
  if (!existsSync(envPath)) {
    writeFileSync(envPath, "GOOGLE_AI_API_KEY=COLLE_TA_CLE_ICI\n");
  }

  // Detect project structure
  const patterns = detectPatterns(projectDir);
  const memoryDir = findMemoryDir(projectDir);

  // Write config
  const config = {
    patterns,
    memoryDir: memoryDir || "",
    projectDir,
  };
  writeFileSync(resolve(dir, "config.json"), JSON.stringify(config, null, 2));

  console.log("[RAG] Initialized in", dir);
  console.log("[RAG] Detected patterns:", patterns.join(", "));
  if (memoryDir) {
    console.log("[RAG] Memory dir:", memoryDir);
  } else {
    console.log("[RAG] No Claude memory directory found (optional)");
  }
  console.log("");
  console.log("Next steps:");
  console.log("  1. Add your Google AI API key in rag/.env");
  console.log("  2. Run: rag index");
  console.log("  3. Run: rag install-hooks");
  console.log("  4. Test: rag query \"how does auth work\"");
}
