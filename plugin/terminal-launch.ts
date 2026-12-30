// New Claude terminals without the relay (hook `agent.launch.before`, review of 2026-12-06).
//
// Orca adds its MCP servers to a terminal agent only when the launch command is the plain agent
// CLI: for Claude, a program whose file name is `claude` (`--mcp-config=<file>` after it). With
// the relay as Claude's Command, terminal Claude got none of them. The relay does nothing in a
// terminal anyway (it passes the session through), so for a new terminal launch the worker puts
// the real Claude in place of the relay. Orca runs this hook before it adds the MCP servers.
// Chats never pass through this hook: they keep the relay and the translation.

import type { FoundClaude } from './support.ts';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalDir = (d: string) => d.trim().replace(/^"|"$/g, '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

/**
 * What to start instead of the relay: `claude` when the Claude that the relay found is the first
 * one on PATH (the terminal then starts it as with Orca's default Command), else its full path.
 * Null when the relay found no Claude, or found only an npm/pnpm script outside PATH.
 */
export function replacementFor(found: FoundClaude | null, pathEnv: string | undefined, platform: NodeJS.Platform = process.platform): string | null {
  if (!found?.found || !found.program) return null;
  // A shim is always found on PATH (or named in the user's settings): `claude` starts it.
  if (found.kind === 'shim') return 'claude';
  const program = found.program;
  if (!(platform === 'win32' ? /(^|[\\/])claude\.exe$/i : /(^|\/)claude$/).test(program)) return null;
  const delimiter = platform === 'win32' ? ';' : ':';
  const dir = normalDir(program.replace(/[\\/][^\\/]*$/, ''));
  const onPath = (pathEnv ?? '').split(delimiter).some((d) => d.trim() !== '' && normalDir(d) === dir);
  return onPath ? 'claude' : program;
}

/**
 * The relay's path as the user pastes it into Orca's Command setting. Orca cuts a Command at the
 * first space outside quotes, so a path with a space (a Windows user name with one) needs quotes.
 */
export const asCommand = (path: string) => (/[\s&|<>^()';,`]/.test(path) ? `"${path}"` : path);

/**
 * The launch command with the relay replaced, or null when the command does not start this relay
 * (another Command, the default `claude`) or the replacement cannot be written safely. Only the
 * relay's own path is changed, in the same quotes; everything else stays as it is.
 *
 * A full path gets forward slashes in double quotes, and where the relay was written with them:
 * in Git Bash a backslash there is an escape, so Orca did not see `claude` and left out its MCP
 * servers, or the shell did not find the program. PowerShell and cmd accept both kinds.
 */
export function withoutRelay(command: string, relayPath: string, replacement: string): string | null {
  // The relay's path with either kind of slash, in no quotes, double quotes or single quotes.
  // Only the first one: the program comes before its arguments, and a prompt that names the
  // relay's path is an argument (it was changed too until 2026-12-14).
  const path = relayPath.split(/[\\/]/).map(escapeRegExp).join('[\\\\/]');
  const token = new RegExp(`(^|[\\s&;|(])(?:"(${path})"|'(${path})'|(${path}))(?=$|[\\s;|&)])`, 'i');
  const forward = replacement.replace(/\\/g, '/');
  let changed = false;
  let unsafe = false;
  const out = command.replace(token, (_m, before: string, dq?: string, sq?: string, bare?: string) => {
    changed = true;
    if (dq !== undefined) return `${before}"${forward}"`;
    if (sq !== undefined) return `${before}'${sq.includes('/') ? forward : replacement}'`;
    if (bare !== undefined && /\s/.test(replacement)) unsafe = true;
    return `${before}${bare?.includes('/') ? forward : replacement}`;
  });
  return changed && !unsafe ? out : null;
}
