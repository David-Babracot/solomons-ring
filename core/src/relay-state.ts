// What the core knows about the relay (PLAN-plugin.md step 4): the relay reports the start of each
// chat and the first problem with the stream of `claude` in that chat (`POST /relay/report`). The
// setup panel shows it ("relay seen in a chat"), and the status bar warns about a problem. The
// state is kept in `relay.json` in the data folder, so a new core still knows it. Reports hold the
// relay version, the path of `claude`, counts, times and the kind of a problem, never text.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RELAY_STATE_FILE = 'relay.json';

export interface RelayProblem {
  at: number;
  kind: string;
  version: string;
}

export interface RelayState {
  /** The version of the relay that reported last. */
  version: string | null;
  /** When the last chat started through the relay (epoch ms). */
  last_chat_at: number | null;
  /** Chats reported since the state file was made. */
  chats: number;
  /** The path of the real `claude` that the relay started last. */
  claude: string | null;
  /** The path of the relay that reported the last chat (relay 0.6.1 and newer). */
  path: string | null;
  /** The newest problem with the stream; cleared by the panel or by a newer relay version. */
  problem: RelayProblem | null;
}

const EMPTY: RelayState = { version: null, last_chat_at: null, chats: 0, claude: null, path: null, problem: null };

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f]/.test(v) ? v : null);

/** Compares two versions such as `0.6.1` and `0.10.0` by their numbers (negative: a is older). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((p) => Number.parseInt(p, 10));
  const pb = b.split(/[.+-]/).map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x - y;
  }
  return 0;
}

export class RelayStateStore {
  private file: string;
  state: RelayState;

  constructor(dataDir: string) {
    this.file = join(dataDir, RELAY_STATE_FILE);
    this.state = { ...EMPTY };
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      this.state = {
        version: text(raw.version, 32),
        last_chat_at: Number.isFinite(raw.last_chat_at) ? raw.last_chat_at : null,
        chats: Number.isInteger(raw.chats) && raw.chats >= 0 ? raw.chats : 0,
        claude: text(raw.claude, 1024),
        path: text(raw.path, 1024),
        problem: raw.problem && text(raw.problem.kind, 200) && Number.isFinite(raw.problem.at) ? { at: raw.problem.at, kind: raw.problem.kind, version: text(raw.problem.version, 32) ?? '' } : null,
      };
    } catch {
      // No file yet, or a broken one: start empty.
    }
  }

  /**
   * Applies one report. Returns an error text for a report that is not valid, else null.
   * `event`: `chat` (a chat started), `problem` (the relay could not read the stream), `clear`
   * (the user dismissed the problem).
   */
  report(body: any, now = Date.now()): string | null {
    const event = body?.event;
    if (event === 'clear') {
      this.state.problem = null;
      this.save();
      return null;
    }
    const version = text(body?.version, 32);
    if (!version) return 'version is required (at most 32 characters)';
    if (event === 'chat') {
      // A newer relay than the one with the problem: the problem may be fixed. An older relay
      // (a chat that started before an update) leaves it (review after step 4).
      if (this.state.problem && compareVersions(version, this.state.problem.version) > 0) this.state.problem = null;
      this.state.version = version;
      this.state.last_chat_at = now;
      this.state.chats += 1;
      const claude = text(body?.claude, 1024);
      if (claude) this.state.claude = claude;
      // An older relay sends no path: then the path is unknown, not the one of an earlier chat.
      this.state.path = text(body?.path, 1024);
    } else if (event === 'problem') {
      const kind = text(body?.kind, 200);
      if (!kind) return 'kind is required (at most 200 characters)';
      // Only the problem: `version` and `path` describe the last chat, which another relay may
      // have started.
      this.state.problem = { at: now, kind, version };
    } else {
      return 'event must be chat, problem or clear';
    }
    this.save();
    return null;
  }

  private save(): void {
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      renameSync(tmp, this.file);
    } catch {
      // The state is a help for the setup panel; the core works without it.
    }
  }
}
