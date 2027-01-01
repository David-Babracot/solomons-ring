// Stops a core of our data folder that runs on another port than the settings name (plugin worker,
// core 0.21.0). After a change of the port the old core would go on, and it holds the lock of the
// data folder, so the new one could not start.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOKEN_FILE } from '../core/src/config.ts';
import { canListen } from '../core/src/port.ts';
import { readRunning } from '../core/src/running.ts';

const answers = async (port: number): Promise<boolean> => {
  try {
    // Without the token: it goes only to a core.
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok && ((await r.json()) as { name?: string }).name === 'solomons-ring-core';
  } catch {
    return false;
  }
};

/** Whether the core on this port belongs to our data folder: only then it shows the details of `/health`. */
const isOurs = async (port: number, token: string): Promise<boolean> => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000) });
    return ((await r.json()) as { settings?: unknown }).settings !== undefined;
  } catch {
    return false;
  }
};

/** The port that the relay's settings file names: the one of the last worker, also after a restart. */
export function portOfRelaySettings(file: string): number | undefined {
  try {
    const port = Number(/^core\s*=\s*127\.0\.0\.1:(\d{1,5})\s*$/m.exec(readFileSync(file, 'utf8'))?.[1]);
    return port > 0 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** A text for the user when a living core holds the data folder without an answer. */
export function holderOf(dataDir: string): string | undefined {
  const r = readRunning(dataDir);
  if (!r) return undefined;
  try {
    process.kill(r.pid, 0);
  } catch (e) {
    // EPERM: it lives, but belongs to another user.
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return undefined;
  }
  return `another core (process ${r.pid}, port ${r.port}) holds the data folder and does not answer; end this process or restart the computer`;
}

/**
 * `port`: the port of the settings now; `before`: earlier ports (a core before 0.21.0 writes no
 * `core.json`). The reason when such a core runs on; nothing is stopped while the new port is in
 * use. A core that does not know our token belongs to another data folder and stays.
 */
export async function stopCoresElsewhere(o: { dataDir: string; port: number; before: Iterable<number>; log: (msg: string) => void; waitMs?: number }): Promise<string | undefined> {
  const ports = new Set(o.before);
  const running = readRunning(o.dataDir);
  if (running) ports.add(running.port);
  ports.delete(o.port);
  for (const port of ports) {
    let token: string;
    try {
      token = readFileSync(join(o.dataDir, TOKEN_FILE), 'utf8').trim();
    } catch {
      // Our cores write a token: without one, the core there belongs to another data folder.
      return undefined;
    }
    if (!(await answers(port)) || !(await isOurs(port, token))) continue;
    const free = await canListen(o.port);
    if (!free.ok) return `port ${o.port} is in use (${free.code}); choose another port in the settings file`;
    let status = 0;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/shutdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ keep_model: true }),
        signal: AbortSignal.timeout(5000),
      });
      status = r.status;
    } catch {
      // The core ended meanwhile: the check below decides.
    }
    const until = Date.now() + (o.waitMs ?? 10_000);
    let gone = !(await answers(port));
    while (!gone && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      gone = !(await answers(port));
    }
    o.log(gone ? `the core on the earlier port ${port} is stopped` : `the core on the earlier port ${port} does not stop (${status})`);
    if (!gone) return `the core on the earlier port ${port} does not stop`;
  }
  return undefined;
}
