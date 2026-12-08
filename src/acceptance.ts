import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISTRICT, handover, manifest, tile } from './fixtures';
import { receive } from './desk/import';
import { Journal } from './desk/journal';
import { briefing, exportCycle } from './desk/release';
import { planHandover } from './desk/correction';
import { encodeArchive, scanArchive } from './wire/archive';
import { encodeCorrection, isCorrection, scanCorrection } from './wire/correction';
import { Entry } from './model';

const work = mkdtempSync(join(tmpdir(), 'ice-desk-'));
try {
  const desk = new Journal(work);
  const files = handover();
  for (const file of files) {
    const received = receive(desk, file.bytes);
    assert.equal(received.state, 'committed');
    console.log(file.name, received.state);
  }
  assert.equal(receive(desk, files[0].bytes).state, 'duplicate');
  const before = briefing(desk, DISTRICT);
  assert.equal(before?.routes[0]?.gate, 'watch');
  const patch = encodeArchive(manifest('station'), [tile({ revision: 2 }, 32), tile({ revision: 2 }, 45)], false);
  const first = scanArchive(patch).entries[0];
  patch[first.offset + 18] ^= 1;
  const received = receive(desk, patch);
  assert.equal(received.state, 'committed');
  assert.equal(scanArchive(patch).issues[0]?.code, 'checksum');
  assert.deepEqual(briefing(desk, DISTRICT)?.counts, { tile: 2, track: 1, advisory: 1 });
  assert.equal(scanArchive(exportCycle(desk, DISTRICT, 'station')).entries.length, 2);
  console.log('交接台完成来源核对、损坏记录隔离和离线再导出');

  // ---- 更正（差异）交接协议 ----
  const baselineEntries: Entry[] = Array.from({ length: 16 }, (_, i) => tile({ revision: 1, confidence: 70 }, 100 + i));
  const baselineBytes = encodeArchive(manifest('station'), baselineEntries);
  assert.equal(receive(desk, baselineBytes).state, 'committed');
  const baselineDigest = scanArchive(baselineBytes).digest;

  // 少量观测变更：计划器选择更正，且发送量不超过全量重发的一半
  const current = baselineEntries.map((entry, index) =>
    (index === 5 ? tile({ revision: 2, confidence: 81 }, entry.key) : entry));
  const plan = planHandover({
    manifest: manifest('station'), baselineEntries, currentEntries: current, baselineDigest,
  });
  assert.equal(plan.mode, 'correction');
  assert.ok(plan.correctionBytes.length * 2 <= plan.fullBytes.length);
  assert.ok(isCorrection(plan.bytes));
  const committed = receive(desk, plan.bytes);
  assert.equal(committed.state, 'committed');
  assert.ok('receipt' in committed && committed.receipt.kind === 'correction');
  console.log('更正包已接受，体积', plan.bytes.length, '对比全量', plan.fullBytes.length);

  // 重复送达
  assert.equal(receive(desk, plan.bytes).state, 'duplicate');

  // 原交接不符 -> 明确阻塞回执，原结果可查
  const stale = encodeCorrection(
    { ...manifest('station'), baselineDigest: baselineDigest },
    [{ item: tile({ revision: 3 }, 105) }],
  );
  const staleOut = receive(desk, stale);
  assert.equal(staleOut.state, 'blocked');
  assert.ok('receipt' in staleOut && staleOut.receipt.issues[0].code === 'baseline-stale');

  // 尾部截断 -> 早到的删除不会让原资料丢失
  const head = scanCorrection(plan.bytes).digest;
  const removal = encodeCorrection(
    { ...manifest('station'), baselineDigest: head },
    [{ remove: { kind: 'tile', key: 100 } }, { item: tile({ revision: 3 }, 105) }],
  );
  const truncated = receive(desk, removal.subarray(0, removal.length - 2));
  assert.equal(truncated.state, 'blocked');
  assert.ok('receipt' in truncated && truncated.receipt.issues[0].terminal);
  assert.equal(briefing(desk, DISTRICT)?.counts.tile, 18);

  // 完整重发后删除生效
  assert.equal(receive(desk, removal).state, 'committed');
  assert.equal(briefing(desk, DISTRICT)?.counts.tile, 17);

  // 更正后的再导出可在对端按全量接收，还原相同业务状态
  const peerDir = mkdtempSync(join(tmpdir(), 'ice-peer-'));
  try {
    const peer = new Journal(peerDir);
    const exported = exportCycle(desk, DISTRICT, 'station');
    assert.equal(receive(peer, exported).state, 'committed');
    assert.equal(briefing(peer, DISTRICT)?.counts.tile, briefing(desk, DISTRICT)?.counts.tile);
  } finally {
    rmSync(peerDir, { recursive: true, force: true });
  }
  console.log('更正交接完成原交接核对、截断保护、重复回执与再导出往返');

  // CLI 产物仍可离线检查
  const sample = join(work, 'sample.iced');
  writeFileSync(sample, plan.bytes);
  assert.ok(scanCorrection(plan.bytes).frames.length >= 1);
} finally {
  rmSync(work, { recursive: true, force: true });
}
