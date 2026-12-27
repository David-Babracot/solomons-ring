// The program that runs the core as Node. In older versions of Orca the worker ran in Orca's own
// executable, which is Node with ELECTRON_RUN_AS_NODE=1, so `process.execPath` was enough. Orca
// 1.4.322 runs plugin workers in a runtime of its own (`resources\runtime\bun-aot\orca-runtime.exe`),
// which starts no script ("Unknown command: ...server.ts", found 2026-12-26). The worker then looks
// for Orca's executable above that runtime, and else for Node on PATH.

import { existsSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

/** True for a runtime that cannot run the core's source files. */
const isOtherRuntime = (execPath: string, bun: string | undefined) => bun !== undefined || /^(?:orca-runtime|bun)(?:\.exe)?$/i.test(basename(execPath));

export interface NodeSearch {
  execPath: string;
  /** `process.versions.bun`: set in every program built with Bun. */
  bun?: string;
  /** PATH, for a Node of the user's own. */
  path?: string;
  exists?: (path: string) => boolean;
}

/** The program for `ELECTRON_RUN_AS_NODE=1 <program> server.ts`, or null when this PC has none. */
export function nodeProgram(o: NodeSearch): string | null {
  if (!isOtherRuntime(o.execPath, o.bun)) return o.execPath;
  const exists = o.exists ?? existsSync;
  for (let dir = dirname(o.execPath); ; dir = dirname(dir)) {
    const orca = join(dir, 'Orca.exe');
    if (exists(orca)) return orca;
    if (dirname(dir) === dir) break;
  }
  for (const dir of (o.path ?? '').split(delimiter)) {
    // Never the current folder: only absolute entries.
    const folder = dir.trim().replace(/^"(.*)"$/, '$1');
    if (isAbsolute(folder) && exists(join(folder, 'node.exe'))) return join(folder, 'node.exe');
  }
  return null;
}

/** The environment without the switches of the worker's own runtime (they would reach the core, llama-server and Claude). */
export function withoutRuntimeSwitches(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^BUN_(?:OPTIONS|BE_BUN)$/i.test(k)));
}
