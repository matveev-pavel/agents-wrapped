process.env.TZ = 'Europe/Berlin'; // fixtures were written in this time zone; day and year boundaries depend on it
// readLines and zstd archives: every frame is read, a skippable frame is skipped, a cut-off archive is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readLines, zstdFrames } from '../scripts/lib/io.mjs';

const hasZstd = typeof zlib.zstdCompressSync === 'function';
const lines = async (f, st = {}) => { const out = []; for await (const l of readLines(f, st)) out.push(l); return { out, st }; };

test('zstd: all frames, skippable frames and cut-off archives', { skip: !hasZstd && 'Node without built-in zstd' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-io-'));
  try {
    const f1 = zlib.zstdCompressSync(Buffer.from('{"a":1}\n')), f2 = zlib.zstdCompressSync(Buffer.from('{"b":2}\n'));
    const skip = Buffer.concat([Buffer.from([0x50, 0x2a, 0x4d, 0x18, 4, 0, 0, 0]), Buffer.from('abcd')]);
    const two = path.join(dir, 'two.jsonl.zst'); fs.writeFileSync(two, Buffer.concat([f1, f2]));
    assert.deepEqual((await lines(two)).out, ['{"a":1}', '{"b":2}']);
    const sk = path.join(dir, 'skip.jsonl.zst'); fs.writeFileSync(sk, Buffer.concat([skip, f1]));
    assert.deepEqual((await lines(sk)).out, ['{"a":1}']);
    const cut = path.join(dir, 'cut.jsonl.zst'); const both = Buffer.concat([f1, f2]); fs.writeFileSync(cut, both.subarray(0, both.length - 3));
    const r = await lines(cut);
    assert.equal(r.out[0], '{"a":1}');
    assert.equal(r.st.readError, 'ZSTD_TRUNCATED');
    assert.equal(zstdFrames(both).frames.length, 2);
    // a damaged frame does not glue its half-written line to the next frame's first record
    const half = zlib.zstdCompressSync(Buffer.from('{"a":1}\n{"partial":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
    const bad = Buffer.from(half); bad[bad.length - 2] ^= 0xff;
    const glued = path.join(dir, 'glued.jsonl.zst'); fs.writeFileSync(glued, Buffer.concat([bad, f2]));
    assert.ok((await lines(glued)).out.includes('{"b":2}'));
    // lines still join across good frames
    const join = path.join(dir, 'join.jsonl.zst'); fs.writeFileSync(join, Buffer.concat([zlib.zstdCompressSync(Buffer.from('{"c":')), zlib.zstdCompressSync(Buffer.from('3}\n'))]));
    assert.deepEqual((await lines(join)).out, ['{"c":3}']);
    const gone = await lines(path.join(dir, 'missing.jsonl.zst'));
    assert.deepEqual(gone.out, []); assert.ok(gone.st.readError);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
