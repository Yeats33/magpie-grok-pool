#!/usr/bin/env node
import { runXSearchMcpServer } from "../lib/x-search.mjs";

runXSearchMcpServer().catch((error) => {
  process.stderr.write(`${String(error?.message || error)}\n`);
  process.exitCode = 1;
});
