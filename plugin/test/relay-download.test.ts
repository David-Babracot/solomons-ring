// Plugin 0.10.0: the relay from its GitHub release: the pin, the rules for addresses, and a server
// that answers wrongly in every way.

import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { downloadRelay, githubAddress, parsePin, programPlatform, readPin, RelayError, sha256Of, type RelayFile } from '../relay-download.ts';

const data = Buffer.from('a program '.repeat(20_000));
const file: RelayFile = { version: '1.2.3', name: 'solomons-ring-relay-win32-x64.exe', size: data.length, sha256: sha256Of(data) };
const problem = (code: string) => (e: unknown) => e instanceof RelayError && e.problem === code;

/** A server on this PC; `answer` gets the number of the request. */
async function served<T>(answer: (res: ServerResponse, n: number, url: string) => void, use: (base: string, seen: { url: string; headers: Record<string, unknown> }[]) => Promise<T>): Promise<T> {
  const seen: { url: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    answer(res, seen.length, req.url ?? '');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/d`, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const here = (url: URL) => url.hostname === '127.0.0.1';

test('download: the published file, its address, and what the request says', async () => {
  await served(
    (res, n) => (n === 1 ? res.writeHead(302, { Location: '/files/x?sig=secret' }).end() : res.end(data)),
    async (base, seen) => {
      const steps: number[] = [];
      const got = await downloadRelay(file, { base, allowed: here, onProgress: (done, total) => steps.push(done / total) });
      assert.ok(got.equals(data));
      assert.equal(steps.at(-1), 1);
      assert.deepEqual(seen.map((s) => s.url), ['/d/relay-v1.2.3/solomons-ring-relay-win32-x64.exe', '/files/x?sig=secret']);
      for (const s of seen) for (const h of ['authorization', 'cookie', 'referer']) assert.equal(s.headers[h], undefined, h);
    },
  );
});

test('download: a wrong file never comes back', async () => {
  const other = Buffer.from(data);
  other[100] ^= 1;
  const cases: [string, (res: ServerResponse) => void][] = [
    ['one changed bit', (res) => res.end(other)],
    ['shorter', (res) => res.end(data.subarray(1))],
    ['longer', (res) => res.end(Buffer.concat([data, Buffer.from('x')]))],
    ['empty', (res) => res.end()],
    ['a web page', (res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>')],
  ];
  for (const [name, answer] of cases) await served(answer, (base) => assert.rejects(downloadRelay(file, { base, allowed: here }), problem('wrong-file'), name));
  // An endless answer stops as soon as it is too long.
  let sent = 0;
  await served(
    (res) => {
      const more = () => {
        while (!res.destroyed && res.write(data)) sent += data.length;
        if (!res.destroyed) res.once('drain', more);
      };
      more();
    },
    (base) => assert.rejects(downloadRelay(file, { base, allowed: here, timeoutMs: 20_000 }), problem('wrong-file')),
  );
  assert.ok(sent < 200 * data.length, `${sent} bytes`);
});

test('download: errors of the server and the connection have their own codes, and no address in the text', async () => {
  const refused: [string, string, (res: ServerResponse) => void][] = [
    ['404', 'server', (res) => res.writeHead(404).end()],
    ['503', 'server', (res) => res.writeHead(503).end()],
    ['a redirect without an address', 'server', (res) => res.writeHead(302).end()],
    ['another server', 'server', (res) => res.writeHead(302, { Location: 'http://127.0.0.2/x?sig=secret' }).end()],
    ['a circle', 'server', (res) => res.writeHead(302, { Location: '/again' }).end()],
    ['broken in the middle', 'offline', (res) => (res.writeHead(200, { 'Content-Length': data.length }), res.write(data.subarray(0, 1000)), setTimeout(() => res.destroy(), 50))],
  ];
  for (const [name, code, answer] of refused) {
    await served(answer, async (base, seen) => {
      await assert.rejects(downloadRelay(file, { base, allowed: here }), (e: Error) => problem(code)(e) && !e.message.includes('secret'), name);
      assert.ok(seen.length <= 6, `${name}: ${seen.length} requests`);
    });
  }
  await assert.rejects(downloadRelay(file, { base: 'http://127.0.0.1:9/d', allowed: here }), problem('offline'));
});

test('download: a server that says nothing, a stalled file, and a cancel', async () => {
  await served(() => {}, (base) => assert.rejects(downloadRelay(file, { base, allowed: here, timeoutMs: 100 }), problem('timeout')));
  await served((res) => void res.write(data.subarray(0, 10)), (base) => assert.rejects(downloadRelay(file, { base, allowed: here, timeoutMs: 300 }), problem('timeout')));
  const stop = new AbortController();
  await served((res) => void (res.write(data.subarray(0, 10)), setTimeout(() => stop.abort(), 50)), (base) => assert.rejects(downloadRelay(file, { base, allowed: here, signal: stop.signal }), problem('cancelled')));
});

test('download: only addresses of GitHub', () => {
  const ok = ['https://github.com/a/b', 'https://release-assets.githubusercontent.com/x?y=1', 'https://objects.githubusercontent.com/x', 'https://github.com:443/a'];
  const no = ['http://github.com/a', 'https://github.com:8443/a', 'https://github.com.example.com/a', 'https://githubusercontent.com.example.com', 'https://evilgithubusercontent.com/', 'https://gist.github.com/a', 'https://127.0.0.1/a', 'file:///etc/passwd'];
  // A login in the address.
  no.push(`https://${'user'}@github.com/a`);
  for (const u of ok) assert.equal(githubAddress(new URL(u)), true, u);
  for (const u of no) assert.equal(githubAddress(new URL(u)), false, u);
});

test('pin: the file of this plugin version is complete', () => {
  const pin = readPin(fileURLToPath(new URL('../../relay/release.json', import.meta.url)));
  assert.deepEqual([...pin.files.keys()].sort(), ['darwin-arm64', 'win32-x64']);
  for (const [platform, f] of pin.files) {
    assert.equal(f.name, `solomons-ring-relay-${platform}${platform.startsWith('win32') ? '.exe' : ''}`);
    assert.equal(pin.known.get(`${platform}:${f.sha256}`), f.version);
  }
  // Relay 0.9.1 of release v0.8.1: known, so it keeps working.
  assert.equal(pin.known.get('darwin-arm64:cdef464226e16c2a5086ca808cbc508a30809a8eed52a40e9821fa7c7a44e6d7'), '0.9.1');
});

test('pin: anything that could change the address or the limits is refused', () => {
  const good = () => ({ version: '1.0.0', files: { 'win32-x64': { name: 'solomons-ring-relay-win32-x64.exe', size: 5, sha256: 'a'.repeat(64) } } }) as any;
  assert.equal(parsePin(good()).files.size, 1);
  const bad: [string, (p: any) => void][] = [
    ['version', (p) => (p.version = '1.0.0/../../evil')],
    ['no version', (p) => delete p.version],
    ['name with a path', (p) => (p.files['win32-x64'].name = '../x.exe')],
    ['another name', (p) => (p.files['win32-x64'].name = 'setup.exe')],
    ['size 0', (p) => (p.files['win32-x64'].size = 0)],
    ['too large', (p) => (p.files['win32-x64'].size = 11 * 1024 * 1024)],
    ['size as text', (p) => (p.files['win32-x64'].size = '5')],
    ['short checksum', (p) => (p.files['win32-x64'].sha256 = 'a'.repeat(63))],
    ['capitals', (p) => (p.files['win32-x64'].sha256 = 'A'.repeat(64))],
    ['platform', (p) => (p.files['linux-x64'] = p.files['win32-x64'])],
    ['no files', (p) => (p.files = [])],
    ['earlier', (p) => (p.earlier = [{ version: '1.0.0', platform: 'win32-x64', sha256: 'x' }])],
  ];
  for (const [name, change] of bad) {
    const p = good();
    change(p);
    assert.throws(() => parsePin(p), problem('bad-pin'), name);
  }
  for (const p of [null, 5, [], 'x']) assert.throws(() => parsePin(p), problem('bad-pin'));
});

test('program: the system comes from the first bytes', () => {
  const mac = (cpu: number) => {
    const b = Buffer.alloc(64);
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(cpu, 4);
    return b;
  };
  const win = (machine: number) => {
    const b = Buffer.alloc(200);
    b.write('MZ');
    b.writeUInt32LE(100, 60);
    b.write('PE\0\0', 100, 'latin1');
    b.writeUInt16LE(machine, 104);
    return b;
  };
  assert.deepEqual([mac(0x0100000c), mac(0x01000007), win(0x8664), win(0xaa64)].map(programPlatform), ['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64']);
  const broken = win(0x8664);
  broken.writeUInt32LE(5000, 60);
  for (const b of [Buffer.alloc(0), Buffer.from('MZ'), Buffer.alloc(200), broken, Buffer.from('#!/bin/sh\n'.repeat(20))]) assert.equal(programPlatform(b), null);
});
