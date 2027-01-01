// The document tool in the worker (plugin 0.9.0): what the panel shows of it, and the folder where a
// terminal agent starts. Apart from the worker, so that it is tested without Orca.

import { isAbsolute } from 'node:path';
import type { DocumentProblem, DocumentState } from './protocol.ts';

/** The manifest names the document tool at this port; Orca reaches it nowhere else. */
export const MANIFEST_PORT = 8790;

/**
 * The folder of a workspace. Orca's id of a local workspace is `<project>::<path>` (seen with Orca
 * 1.4.327); another form gives no folder, and the user can then allow it in the panel.
 */
export function folderOfLaunch(workspaceId: unknown): string | null {
  if (typeof workspaceId !== 'string') return null;
  const at = workspaceId.indexOf('::');
  const path = at < 0 ? '' : workspaceId.slice(at + 2);
  return isAbsolute(path) ? path : null;
}

/** The folders of the workspaces on this computer (`workspace.list`). */
export function localFolders(answer: unknown): string[] {
  const list = (answer as { workspaces?: unknown } | undefined)?.workspaces;
  if (!Array.isArray(list)) return [];
  return list.filter((w) => (w?.hostId === null || w?.hostId === undefined || w?.hostId === 'local') && typeof w?.path === 'string' && isAbsolute(w.path)).map((w) => w.path as string);
}

/** The answer of `GET /documents`; null for a core that has no such request. */
export function documentState(answer: unknown, port = MANIFEST_PORT): DocumentState | null {
  const a = answer as Partial<DocumentState> | undefined;
  if (!Array.isArray(a?.running) || !Array.isArray(a.blocked) || !Array.isArray(a.approved)) return null;
  return { running: a.running, blocked: a.blocked.map((b) => ({ ...b, choices: Array.isArray(b.choices) ? b.choices : [] })), approved: a.approved, unsaved: a.unsaved === true, wrongPort: port === MANIFEST_PORT ? null : port };
}

/** What the panel says about an answer of the core to a press; null when it did what the user asked. */
export function problemOf(r: { status: number; json: any }): DocumentProblem | null {
  if (r.status !== 200) return 'failed';
  const result = r.json?.result;
  return result === 'ok' ? null : result === 'changed' || result === 'not-saved' || result === 'unknown' ? result : 'failed';
}
