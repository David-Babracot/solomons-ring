// The relay from its GitHub release (plugin 0.10.0). Orca's plugin directory refuses repositories
// with executable files, so the plugin carries only `relay/release.json`: the version, the sizes and
// the SHA-256 of the programs that this repository's workflow `relay-build` built. The user presses
// a button in the panel, the worker downloads the program of this system, and only bytes with that
// checksum leave this file. `relay-setup.ts` installs them.
//
// The address is fixed here: neither the panel, nor a setting, nor `release.json` can name another
// one. The checksum decides about the content; the rules for redirects keep the request at GitHub.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { RelayProblem } from './protocol.ts';

export class RelayError extends Error {
  readonly problem: RelayProblem;
  constructor(problem: RelayProblem, detail?: string) {
    super(detail ?? problem);
    this.problem = problem;
  }
}

export interface RelayFile {
  version: string;
  name: string;
  size: number;
  sha256: string;
}

export interface RelayPin {
  /** The relay of each system that this plugin version installs. */
  files: Map<string, RelayFile>;
  /** The versions of all published relays of each system, by their checksum (`<platform>:<sha256>`). */
  known: Map<string, string>;
}

const RELEASES = 'https://github.com/David-Babracot/solomons-ring/releases/download';
/** The relay has about 1 MB; no pin may ask for more than this. */
export const MAX_RELAY_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const NAME = /^solomons-ring-relay-[a-z0-9]+-[a-z0-9]+(\.exe)?$/;
const PLATFORM = /^(win32|darwin)-(x64|arm64)$/;

/** Checks `relay/release.json`; throws `bad-pin`. */
export function parsePin(raw: any): RelayPin {
  const bad = (why: string): never => {
    throw new RelayError('bad-pin', `relay/release.json: ${why}`);
  };
  if (typeof raw?.version !== 'string' || !VERSION.test(raw.version)) bad('version');
  if (typeof raw.files !== 'object' || raw.files === null || Array.isArray(raw.files)) bad('files');
  const pin: RelayPin = { files: new Map(), known: new Map() };
  for (const e of Array.isArray(raw.earlier) ? raw.earlier : []) {
    if (!PLATFORM.test(e?.platform) || !VERSION.test(e.version) || !SHA256.test(e.sha256)) bad('earlier');
    pin.known.set(`${e.platform}:${e.sha256}`, e.version);
  }
  for (const [platform, f] of Object.entries<any>(raw.files)) {
    if (!PLATFORM.test(platform)) bad(`platform ${platform}`);
    if (typeof f?.name !== 'string' || !NAME.test(f.name)) bad(`name of ${platform}`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0 || f.size > MAX_RELAY_BYTES) bad(`size of ${platform}`);
    if (typeof f.sha256 !== 'string' || !SHA256.test(f.sha256)) bad(`sha256 of ${platform}`);
    pin.files.set(platform, { version: raw.version, name: f.name, size: f.size, sha256: f.sha256 });
    pin.known.set(`${platform}:${f.sha256}`, raw.version);
  }
  return pin;
}

export function readPin(file: string): RelayPin {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new RelayError('bad-pin', (e as Error).message);
  }
  return parsePin(raw);
}

export const sha256Of = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The system that a program is for, from its first bytes; null for anything else. */
export function programPlatform(data: Buffer): string | null {
  if (data.length >= 64 && data.toString('latin1', 0, 2) === 'MZ') {
    const at = data.readUInt32LE(60);
    if (at + 6 > data.length || data.toString('latin1', at, at + 4) !== 'PE\0\0') return null;
    const machine = data.readUInt16LE(at + 4);
    return machine === 0x8664 ? 'win32-x64' : machine === 0xaa64 ? 'win32-arm64' : null;
  }
  if (data.length >= 32 && data.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = data.readUInt32LE(4);
    return cpu === 0x0100000c ? 'darwin-arm64' : cpu === 0x01000007 ? 'darwin-x64' : null;
  }
  return null;
}

/** GitHub itself and its servers for release files, by `https` on the normal port, without a login. */
export function githubAddress(url: URL): boolean {
  return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && (url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'));
}

export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** For tests: a server on this PC. */
  base?: string;
  allowed?: (url: URL) => boolean;
  timeoutMs?: number;
}

/** The bytes of a published relay; only bytes with the expected size and checksum come back. */
export async function downloadRelay(file: RelayFile, o: DownloadOptions = {}): Promise<Buffer> {
  const allowed = o.allowed ?? githubAddress;
  const limit = AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS);
  const signal = o.signal ? AbortSignal.any([limit, o.signal]) : limit;
  // Never the address in a message: a redirect of GitHub carries a signature.
  const why = (e: unknown): RelayError => (e instanceof RelayError ? e : o.signal?.aborted ? new RelayError('cancelled') : limit.aborted ? new RelayError('timeout') : new RelayError('offline'));
  let url = new URL(`${o.base ?? RELEASES}/relay-v${file.version}/${file.name}`);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!allowed(url)) throw new RelayError('server', 'a redirect to another server');
    let r: Response;
    try {
      r = await fetch(url, { signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' } });
    } catch (e) {
      throw why(e);
    }
    try {
      const location = r.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(r.status) && location) {
        try {
          url = new URL(location, url);
        } catch {
          throw new RelayError('server', 'a redirect that is no address');
        }
        continue;
      }
      if (r.status !== 200 || !r.body) throw new RelayError('server', `HTTP ${r.status}`);
      return await readExactly(r.body, file, o.onProgress);
    } catch (e) {
      throw why(e);
    } finally {
      await r.body?.cancel().catch(() => {});
    }
  }
  throw new RelayError('server', 'too many redirects');
}

async function readExactly(body: ReadableStream<Uint8Array>, file: RelayFile, onProgress?: (done: number, total: number) => void): Promise<Buffer> {
  const data = Buffer.alloc(file.size);
  let done = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      // The bytes that arrive count, not what the server says about them.
      if (done + part.value.byteLength > file.size) {
        await reader.cancel().catch(() => {});
        throw new RelayError('wrong-file', 'larger than expected');
      }
      data.set(part.value, done);
      done += part.value.byteLength;
      onProgress?.(done, file.size);
    }
  } finally {
    reader.releaseLock();
  }
  if (done !== file.size) throw new RelayError('wrong-file', 'smaller than expected');
  if (sha256Of(data) !== file.sha256) throw new RelayError('wrong-file', 'another checksum');
  return data;
}
