#!/usr/bin/env node

/**
 * RAG CLI — Local semantic search for Claude Code projects
 */

import { init } from "./commands/init.js";
import { index } from "./commands/index.js";
import { query } from "./commands/query.js";
import { installHooks } from "./commands/install-hooks.js";
import { status } from "./commands/status.js";
import { reset } from "./commands/reset.js";
import { files } from "./commands/files.js";
import { config } from "./commands/config.js";
import { dashboard } from "./commands/dashboard.js";

const [command, ...args] = process.argv.slice(2);

const HELP = `
RAG CLI — Local semantic search for Claude Code projects

Commands:
  rag init                 Scaffold rag/ folder in current project
  rag index                Index project files + Claude memory
  rag query "question"     Semantic search in indexed chunks
  rag install-hooks        Add RAG hooks to Claude Code settings
  rag status               Show index stats (files, chunks, size)
  rag reset                Delete index and re-index from scratch
  rag files                List all indexed files
  rag config               Show current config (patterns, memory dir)
  rag config add "pattern" Add a glob pattern to index
  rag config rm "pattern"  Remove a glob pattern
  rag dashboard            Open memory manager dashboard in browser

Options:
  --help, -h               Show this help
`;

async function main() {
  switch (command) {
    case "init":
      await init(process.cwd());
      break;
    case "index":
      await index(process.cwd());
      break;
    case "query":
      if (!args.length) {
        console.error('Usage: rag query "your question"');
        process.exit(1);
      }
      await query(process.cwd(), args.join(" "));
      break;
    case "install-hooks":
      await installHooks(process.cwd());
      break;
    case "status":
      await status(process.cwd());
      break;
    case "reset":
      await reset(process.cwd());
      break;
    case "files":
      await files(process.cwd());
      break;
    case "config":
      await config(process.cwd(), args);
      break;
    case "dashboard":
      await dashboard(process.cwd());
      break;
    default:
      console.log(HELP);
      break;
  }
}

main().catch((err) => {
  console.error(`[RAG] Error: ${err.message}`);
  process.exit(1);
});
