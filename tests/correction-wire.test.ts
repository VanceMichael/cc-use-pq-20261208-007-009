import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest, tile, track } from '../src/fixtures';
import { encodeArchive, scanArchive } from '../src/wire/archive';
import { CORRECTION_MAGIC, correctionDigest, encodeCorrection, isCorrection, scanCorrection } from '../src/wire/correction';
import { crc32 } from '../src/wire/cursor';

const BASELINE = 'a'.repeat(64);

test('更正包自描述原交接指纹，写入帧与删除帧可完整往返', () => {
  const changes = [
    { item: tile({ revision: 2, confidence: 81 }) },
    { remove: { kind: 'track' as const, key: 22 } },
  ];
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, changes, false);
  assert.ok(isCorrection(bytes));
  assert.ok(bytes.subarray(0, 4).equals(CORRECTION_MAGIC));
  assert.equal(isCorrection(encodeArchive(manifest('station'), [tile()])), false);
  const scan = scanCorrection(bytes);
  assert.equal(scan.digest, correctionDigest(bytes));
  assert.equal(scan.manifest.baselineDigest, BASELINE);
  assert.equal(scan.manifest.district, manifest('station').district);
  assert.deepEqual(scan.frames.map(f => [f.kind, f.key, f.type]), [
    ['upsert', 11, 'tile'],
    ['delete', 22, 'track'],
  ]);
  assert.deepEqual(scan.frames[0].item, tile({ revision: 2, confidence: 81 }));
  assert.equal(scan.footprint.deletes, 1);
  assert.equal(scan.issues.length, 0);
});

test('更正包头部损坏给出具体 invalid 原因而不是误判为全量归档', () => {
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, [{ item: tile() }]);
  const wrongMagic = Buffer.from(bytes);
  wrongMagic[0] = 0;
  assert.throws(() => scanCorrection(wrongMagic), /更正包标记/);
  const wrongVersion = Buffer.from(bytes);
  wrongVersion[4] = 9;
  assert.throws(() => scanCorrection(wrongVersion), /版本/);
  // 包头：4 魔数 + 1 版本 + 1 来源 + 4 周期 + 2 区段长度 + 8 区段名 + 64 指纹
  const digestOffset = 4 + 1 + 1 + 4 + 2 + Buffer.byteLength(manifest('station').district, 'utf8');
  const badDigest = Buffer.from(bytes);
  badDigest.write('zz', digestOffset, 'ascii');
  assert.throws(() => scanCorrection(badDigest), /原交接指纹/);
});

test('删除帧在尾部截断时产生终局问题，且已解析的删除不会落地', () => {
  const changes = [
    { item: tile({ revision: 2 }) },
    { remove: { kind: 'tile' as const, key: 12 } },
  ];
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, changes, false);
  const scan = scanCorrection(bytes);
  const deleteOffset = scan.frames[1].offset;
  const cropped = scanCorrection(bytes.subarray(0, deleteOffset + 3));
  assert.equal(cropped.issues[0].code, 'delete-truncated');
  assert.equal(cropped.issues[0].terminal, true);
  assert.equal(cropped.frames.filter(f => f.kind === 'delete').length, 0);
});

test('写入帧截断与校验失败按全量归档同样的边界规则隔离', () => {
  const changes = [{ item: tile({ revision: 2 }) }, { item: tile({ revision: 2 }, 13) }];
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, changes, false);
  const scan = scanCorrection(bytes);
  const second = scan.frames[1];
  const headerCut = scanCorrection(bytes.subarray(0, second.offset + 3));
  assert.equal(headerCut.issues[0].code, 'frame-header');
  assert.equal(headerCut.issues[0].terminal, true);
  const bodyCut = scanCorrection(bytes.subarray(0, bytes.length - 1));
  assert.equal(bodyCut.issues[0].code, 'frame-truncated');
  assert.equal(bodyCut.issues[0].terminal, true);
  const corrupt = Buffer.from(bytes);
  corrupt[scan.frames[0].offset + 18] ^= 1;
  const isolated = scanCorrection(corrupt);
  assert.equal(isolated.issues[0].code, 'checksum');
  assert.equal(isolated.issues[0].terminal, false);
  assert.deepEqual(isolated.frames.map(f => f.key), [13]);
});

test('删除帧保留字节非零或编号非法时单独报错，不影响其他帧', () => {
  const bytes = encodeCorrection(
    { ...manifest('station'), baselineDigest: BASELINE },
    [{ remove: { kind: 'tile', key: 12 } }],
    false,
  );
  const scan = scanCorrection(bytes);
  const offset = scan.frames[0].offset;
  const reserved = Buffer.from(bytes);
  reserved[offset + 5] = 1;
  assert.equal(scanCorrection(reserved).issues[0].code, 'delete-format');
  const badKey = Buffer.from(bytes);
  badKey.writeUInt32BE(0, offset + 1);
  assert.equal(scanCorrection(badKey).issues[0].code, 'value');
});

test('尾部附加字节在更正包中同样被识别为终局问题', () => {
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, [{ item: tile() }], false);
  const withTail = Buffer.concat([bytes, Buffer.from([9, 9])]);
  const scan = scanCorrection(withTail);
  assert.equal(scan.issues[0].code, 'archive-tail');
  assert.equal(scan.issues[0].terminal, true);
});

test('压缩写入帧与未压缩帧共用校验和及展开体积核对', () => {
  const big = tile({
    revision: 2, width: 24, height: 24,
    cells: Array.from({ length: 576 }, (_, i) => i % 60),
  }, 40);
  const bytes = encodeCorrection({ ...manifest('station'), baselineDigest: BASELINE }, [{ item: big }], true);
  const scan = scanCorrection(bytes);
  assert.deepEqual(scan.frames[0].item, big);
  const offset = scan.frames[0].offset;
  const tampered = Buffer.from(bytes);
  tampered.writeUInt32BE(crc32(Buffer.from([1, 2, 3])), offset + 14);
  assert.equal(scanCorrection(tampered).issues[0].code, 'checksum');
});
