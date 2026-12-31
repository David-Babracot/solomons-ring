// Whether this computer still has a port free. Used before anything is written or stopped for a
// core on that port. No `node:sqlite` here: the plugin worker (Bun) uses it too.

import { createServer } from 'node:net';

export function canListen(port: number): Promise<{ ok: true } | { ok: false; code: string }> {
  if (port === 0) return Promise.resolve({ ok: true });
  return new Promise((done) => {
    const s = createServer();
    s.once('error', (e: NodeJS.ErrnoException) => done({ ok: false, code: e.code ?? e.message }));
    s.listen(port, '127.0.0.1', () => s.close(() => done({ ok: true })));
  });
}
