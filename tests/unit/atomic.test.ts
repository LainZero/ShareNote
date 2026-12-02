import { describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { atomicWrite, readJsonWithFallback } from '../../src/main/core/atomic';
import { FaultyFs, tmpDir } from '../helpers';

describe('atomicWrite', () => {
  it('writes, verifies and keeps the previous generation', async () => {
    const d = await tmpDir();
    const fs = new FaultyFs();
    const f = path.join(d, 'a.json');
    await atomicWrite(fs, f, '{"v":1}', { keepPrev: true });
    await atomicWrite(fs, f, '{"v":2}', { keepPrev: true });
    expect(await fsp.readFile(f, 'utf8')).toBe('{"v":2}');
    expect(await fsp.readFile(`${f}.prev`, 'utf8')).toBe('{"v":1}');
    expect((await fsp.readdir(d)).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  for (const [op, code, kind] of [
    ['writeFileSync', 'ENOSPC', 'noSpace'],
    ['writeFileSync', 'EACCES', 'permission'],
    ['writeFileSync', 'ENOTCONN', 'offline'],
    ['readFile', 'EIO', 'offline'],
    ['rename', 'EBUSY', 'busy'],
  ] as const) {
    it(`never damages the original on ${op} ${code}`, async () => {
      const d = await tmpDir();
      const fs = new FaultyFs();
      const f = path.join(d, 'a.json');
      await atomicWrite(fs, f, 'ORIGINAL');
      fs.faults.push({ op, code, match: /\.tmp-|a\.json$/ });
      await expect(atomicWrite(fs, f, 'NEW')).rejects.toMatchObject({ kind });
      expect(await fsp.readFile(f, 'utf8')).toBe('ORIGINAL');
      fs.faults = [];
      expect((await fsp.readdir(d)).filter((n) => n.includes('.tmp-'))).toEqual([]);
    });
  }

  it('retries a transiently locked rename (EPERM from AV scanner)', async () => {
    const d = await tmpDir();
    const fs = new FaultyFs();
    const f = path.join(d, 'a.json');
    fs.faults.push({ op: 'rename', code: 'EPERM', times: 3 });
    await atomicWrite(fs, f, 'X');
    expect(await fsp.readFile(f, 'utf8')).toBe('X');
  });

  it('detects a corrupted write by read-back verification', async () => {
    const d = await tmpDir();
    const fs = new FaultyFs();
    const f = path.join(d, 'a.json');
    await atomicWrite(fs, f, 'ORIGINAL');
    const inner = fs.inner;
    fs.inner = { ...inner, readFile: async (p) => (p.includes('.tmp-') ? Buffer.from('garbage') : inner.readFile(p)) };
    await expect(atomicWrite(fs, f, 'NEW')).rejects.toMatchObject({ kind: 'corrupt' });
    fs.inner = inner;
    expect(await fsp.readFile(f, 'utf8')).toBe('ORIGINAL');
  });

  it('falls back to .prev when the main file is corrupt', async () => {
    const d = await tmpDir();
    const fs = new FaultyFs();
    const f = path.join(d, 'a.json');
    await atomicWrite(fs, f, '{"v":1}', { keepPrev: true });
    await atomicWrite(fs, f, '{"v":2}', { keepPrev: true });
    await fsp.writeFile(f, '{"v":'); // truncated (e.g. written by a broken tool)
    const r = await readJsonWithFallback<{ v: number }>(fs, f);
    expect(r).toEqual({ value: { v: 1 }, fromPrev: true });
  });
});
