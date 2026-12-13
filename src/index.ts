#!/usr/bin/env node
// stdio MCP server. stdout carries the protocol: diagnostics go to stderr only.

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./tools.js";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`[yerminal-apps-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
