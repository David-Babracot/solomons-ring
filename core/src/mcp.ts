// MCP server of the document tool over stdio (JSON-RPC 2.0, one message per line), for agents
// outside Orca. Inside Orca, the plugin declares the core's HTTP endpoint `/mcp` instead.
// Relative paths are resolved against the working directory of the agent that started the server.
// Usage: node --disable-warning=ExperimentalWarning core/src/mcp.ts

import { createInterface } from 'node:readline';
import { coreLanguage, coreTranslator, ensureCore } from './client.ts';
import { config } from './config.ts';
import { profileFor } from './languages/index.ts';
import { handleRpc, type ToolContext } from './mcp-protocol.ts';

const ctx: ToolContext = {
  entrance: 'stdio',
  prepare: ensureCore,
  // The running core's language decides, not the settings file of this process.
  language: async () => profileFor(await coreLanguage()),
  translator: (lang) => coreTranslator(lang.code),
};

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  const answer = await handleRpc(msg, profileFor(config.language), ctx);
  if (answer) send(answer);
});
