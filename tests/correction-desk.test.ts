import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { advisory, CYCLE, DISTRICT, handover, manifest, tile, track } from '../src/fixtures';
import { Entry } from '../src/model';
import { receive } from '../src/desk/import';
import { Journal } from '../src/desk/journal';
import { planHandover } from '../src/desk/correction';
import { briefing, exportCycle } from '../src/desk/release';
import { encodeArchive, scanArchive } from '../src/wire/archive';
import { encodeCorrection, scanCorrection } from '../src/wire/correction';

function withDesk<T>(operation: (desk: Journal) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'desk-corr-'));
  try {
    return operation(new Journal(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function head(desk: Journal, issuer: string): string | undefined {
  return desk.view().streams?.[DISTRICT + '|' + issuer + '|' + CYCLE]?.digest;
}

test('更正包仅在原交接与链路头相符且整份可核实时才生效', () => withDesk(desk => {
  const station = handover()[0].bytes;
  assert.equal(receive(desk, station).state, 'committed');
  const baseline = scanArchive(station).digest;
  const patch = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ item: tile({ revision: 2, confidence: 81 }) }],
  );
  const result = receive(desk, patch);
  assert.equal(result.state, 'committed');
  assert.ok('receipt' in result);
  assert.equal(result.receipt.kind, 'correction');
  assert.equal(result.receipt.baselineDigest, baseline);
  assert.equal(head(desk, 'station'), scanCorrection(patch).digest);
  const stored = briefing(desk, DISTRICT);
  if (!stored) throw new Error('区段应可查询');
  assert.equal(stored.counts.tile, 1);
}));

test('原交接未知或与当前链路头不符时拒绝更正，原结果始终可查', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  const baseline = scanArchive(station).digest;
  const unknown = encodeCorrection(
    { ...manifest('station'), baselineDigest: 'b'.repeat(64) },
    [{ item: tile({ revision: 2 }) }],
  );
  const unknownOut = receive(desk, unknown);
  assert.equal(unknownOut.state, 'blocked');
  assert.ok('receipt' in unknownOut);
  assert.equal(unknownOut.receipt.issues[0].code, 'baseline-unknown');
  // 先推进链路，再以旧基线发送
  const first = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ item: tile({ revision: 2, confidence: 60 }) }],
  );
  assert.equal(receive(desk, first).state, 'committed');
  const stale = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ item: tile({ revision: 3 }) }],
  );
  const staleOut = receive(desk, stale);
  assert.equal(staleOut.state, 'blocked');
  assert.ok('receipt' in staleOut);
  assert.equal(staleOut.receipt.issues[0].code, 'baseline-stale');
  assert.equal(briefing(desk, DISTRICT)?.counts.tile, 1);
  assert.equal(head(desk, 'station'), scanCorrection(first).digest);
}));

test('尾部截断的更正包整体拒绝，早到的删除不会让原资料丢失', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  const baseline = scanArchive(station).digest;
  const patch = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ remove: { kind: 'tile', key: 11 } }, { item: tile({ revision: 2 }, 12) }],
    false,
  );
  const truncated = receive(desk, patch.subarray(0, patch.length - 2));
  assert.equal(truncated.state, 'blocked');
  assert.ok('receipt' in truncated);
  assert.equal(truncated.receipt.issues[0].terminal, true);
  assert.equal(briefing(desk, DISTRICT)?.counts.tile, 1);
  assert.equal(head(desk, 'station'), baseline);
  // 完整重发后才生效
  assert.equal(receive(desk, patch).state, 'committed');
  const after = briefing(desk, DISTRICT);
  assert.equal(after?.counts.tile, 1);
  assert.deepEqual(after?.counts, { tile: 1, track: 0, advisory: 0 });
}));

test('同一更正重复送达返回 duplicate 且不重复写台账', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  const baseline = scanArchive(station).digest;
  const patch = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ item: tile({ revision: 2, confidence: 70 }) }],
  );
  assert.equal(receive(desk, patch).state, 'committed');
  const sequence = desk.view().sequence;
  const again = receive(desk, patch);
  assert.equal(again.state, 'duplicate');
  assert.ok('receipt' in again);
  assert.equal(again.receipt.state, 'committed');
  assert.equal(desk.view().sequence, sequence);
  assert.equal(desk.view().receipts.length, 2);
}));

test('删除主体后级联撤出失去依据的航迹与通告，并给出 removed 回执', () => withDesk(desk => {
  for (const file of handover()) assert.equal(receive(desk, file.bytes).state, 'committed');
  const baseline = scanArchive(handover()[0].bytes).digest;
  const patch = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ remove: { kind: 'tile', key: 11 } }],
  );
  const result = receive(desk, patch);
  assert.equal(result.state, 'committed');
  assert.ok('receipt' in result);
  const removed = result.receipt.decisions.filter(d => d.action === 'removed');
  assert.deepEqual(removed.map(d => [d.kind, d.key]).sort(), [
    ['advisory', 33],
    ['tile', 11],
    ['track', 22],
  ]);
  assert.deepEqual(briefing(desk, DISTRICT)?.counts, { tile: 0, track: 0, advisory: 0 });
}));

test('更正不能删除其他来源登记的记录，也不能越过来源权限', () => withDesk(desk => {
  for (const file of handover()) assert.equal(receive(desk, file.bytes).state, 'committed');
  const surveyBaseline = scanArchive(handover()[1].bytes).digest;
  // 测绘班有权处理网格，但目标由站点登记：来源归属拦截
  const overreach = encodeCorrection(
    { ...manifest('survey'), baselineDigest: surveyBaseline },
    [{ remove: { kind: 'tile', key: 11 } }],
  );
  const out = receive(desk, overreach);
  assert.equal(out.state, 'committed');
  assert.ok('receipt' in out);
  assert.match(out.receipt.decisions[0].reason, /其他来源/);
  assert.equal(briefing(desk, DISTRICT)?.counts.tile, 1);
  // 调度岗没有网格权限：类型权限拦截（使用其自己的未受影响链路头）
  const dispatchBaseline = scanArchive(handover()[2].bytes).digest;
  const noPermission = encodeCorrection(
    { ...manifest('dispatch'), baselineDigest: dispatchBaseline },
    [{ remove: { kind: 'tile', key: 11 } }],
  );
  const denied = receive(desk, noPermission);
  assert.equal(denied.state, 'committed');
  assert.ok('receipt' in denied);
  assert.match(denied.receipt.decisions[0].reason, /来源权限/);
  // 删除不存在的目标按 duplicate 记录；测绘链路头未推进，仍以原始全量为基线
  const missing = encodeCorrection(
    { ...manifest('survey'), baselineDigest: surveyBaseline },
    [{ remove: { kind: 'track', key: 999 } }],
  );
  const missingOut = receive(desk, missing);
  assert.equal(missingOut.state, 'committed');
  assert.ok('receipt' in missingOut);
  assert.match(missingOut.receipt.decisions[0].reason, /不存在/);
}));

test('更正链可以逐轮推进，每轮都以上一份已接受资料为基线', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  let baseline = scanArchive(station).digest;
  for (const revision of [2, 3, 4]) {
    const patch = encodeCorrection(
      { ...manifest('station'), baselineDigest: baseline },
      [{ item: tile({ revision, confidence: 50 + revision }) }],
    );
    assert.equal(receive(desk, patch).state, 'committed');
    baseline = scanCorrection(patch).digest;
  }
  assert.equal(head(desk, 'station'), baseline);
  const cycle = desk.view().cycles.find(c => c.district === DISTRICT);
  const tileEntry = cycle?.entries.find(e => e.entry.value.kind === 'tile');
  assert.equal(tileEntry?.entry.value.revision, 4);
  assert.equal(desk.view().receipts.length, 4);
}));

test('相邻两轮仅少量变更时更正发送量不超过全量重发的一半，否则回退全量', () => withDesk(() => {
  const baselineEntries: Entry[] = Array.from({ length: 16 }, (_, i) => tile({ revision: 1, confidence: 70 }, 100 + i));
  const smallChange = baselineEntries.map((e, i) => (i === 5 ? tile({ revision: 2, confidence: 81 }, e.key) : e));
  const small = planHandover({
    manifest: manifest('station'), baselineEntries, currentEntries: smallChange, baselineDigest: 'a'.repeat(64),
  });
  assert.equal(small.mode, 'correction');
  assert.ok(small.correctionBytes.length * 2 <= small.fullBytes.length);
  assert.equal(small.changes.length, 1);
  const allChanged = baselineEntries.map(e => tile({ revision: 2, confidence: 81 }, e.key));
  const large = planHandover({
    manifest: manifest('station'), baselineEntries, currentEntries: allChanged, baselineDigest: 'a'.repeat(64),
  });
  assert.equal(large.mode, 'full');
  const noChange = planHandover({
    manifest: manifest('station'), baselineEntries, currentEntries: baselineEntries, baselineDigest: 'a'.repeat(64),
  });
  assert.equal(noChange.mode, 'full');
  assert.equal(noChange.changes.length, 0);
}));

test('更正接收后的再导出可被新台账按全量接收并还原相同业务状态', () => withDesk(desk => {
  const base: Entry[] = Array.from({ length: 12 }, (_, i) => tile({ revision: 1, confidence: 70 }, 200 + i));
  const baseBytes = encodeArchive(manifest('station'), base);
  receive(desk, baseBytes);
  const baseline = scanArchive(baseBytes).digest;
  const next = base.map((e, i) => (i === 3 ? tile({ revision: 2, confidence: 90 }, e.key) : e))
    .filter(e => e.key !== 210);
  const plan = planHandover({
    manifest: manifest('station'), baselineEntries: base, currentEntries: next, baselineDigest: baseline,
  });
  assert.equal(plan.mode, 'correction');
  assert.equal(receive(desk, plan.bytes).state, 'committed');
  const exported = exportCycle(desk, DISTRICT, 'station');
  const peerDir = mkdtempSync(join(tmpdir(), 'ice-peer-'));
  try {
    const peer = new Journal(peerDir);
    assert.equal(receive(peer, exported).state, 'committed');
    assert.deepEqual(briefing(peer, DISTRICT)?.counts, briefing(desk, DISTRICT)?.counts);
    const mine = scanArchive(exported).entries.map(e => e.item);
    assert.deepEqual(mine, next);
  } finally {
    rmSync(peerDir, { recursive: true, force: true });
  }
}));

test('全量归档接收路径保持兼容，全量重发会把来源流重新锚定为新基线', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  const baseline = scanArchive(station).digest;
  const patch = encodeCorrection(
    { ...manifest('station'), baselineDigest: baseline },
    [{ item: tile({ revision: 2, confidence: 60 }) }],
  );
  receive(desk, patch);
  // 全量重发
  const full = encodeArchive(manifest('station'), [tile({ revision: 3, confidence: 77 })]);
  assert.equal(receive(desk, full).state, 'committed');
  assert.equal(head(desk, 'station'), scanArchive(full).digest);
  // 旧更正基线已失效
  const stale = encodeCorrection(
    { ...manifest('station'), baselineDigest: scanCorrection(patch).digest },
    [{ item: tile({ revision: 4 }) }],
  );
  assert.equal(receive(desk, stale).state, 'blocked');
  // 以新全量为基线可以继续更正
  const fresh = encodeCorrection(
    { ...manifest('station'), baselineDigest: scanArchive(full).digest },
    [{ item: tile({ revision: 4, confidence: 70 }) }],
  );
  assert.equal(receive(desk, fresh).state, 'committed');
}));

test('更正中的写入项仍受修订优先级和依赖核对约束', () => withDesk(desk => {
  for (const file of handover()) assert.equal(receive(desk, file.bytes).state, 'committed');
  const baseline = scanArchive(handover()[1].bytes).digest;
  // 航迹引用不存在的网格，应被 withhold 且不影响既有航迹
  const badTrack = encodeCorrection(
    { ...manifest('survey'), baselineDigest: baseline },
    [{ item: track({ revision: 2, tileKey: 999 }) }],
  );
  const out = receive(desk, badTrack);
  assert.equal(out.state, 'committed');
  assert.ok('receipt' in out);
  assert.match(out.receipt.decisions[0].reason, /尚未接收/);
  assert.equal(briefing(desk, DISTRICT)?.routes.length, 1);
}));

test('更正回执可按 kind 过滤并长期回查，阻塞资料不进入当前区段', () => withDesk(desk => {
  const station = handover()[0].bytes;
  receive(desk, station);
  const baseline = scanArchive(station).digest;
  const blockedPatch = encodeCorrection(
    { ...manifest('station'), baselineDigest: 'c'.repeat(64) },
    [{ item: tile({ revision: 2 }) }],
  );
  receive(desk, blockedPatch);
  const ledger = desk.view();
  const corrections = ledger.receipts.filter(r => r.kind === 'correction');
  assert.equal(corrections.length, 1);
  assert.equal(corrections[0].state, 'blocked');
  assert.equal(ledger.receipts.filter(r => r.kind === 'archive').length, 1);
  // 被阻塞的更正没有推进链路
  assert.equal(head(desk, 'station'), baseline);
}));

test('更正与全量归档共享来源隔离，不同来源的链路头各自独立', () => withDesk(desk => {
  for (const file of handover()) assert.equal(receive(desk, file.bytes).state, 'committed');
  const stationHead = head(desk, 'station');
  const surveyHead = head(desk, 'survey');
  assert.ok(stationHead && surveyHead && stationHead !== surveyHead);
  const dispatchPatch = encodeCorrection(
    { ...manifest('dispatch'), baselineDigest: scanArchive(handover()[2].bytes).digest },
    [{ item: advisory({ revision: 2, reason: '复核后维持观察' }) }],
  );
  assert.equal(receive(desk, dispatchPatch).state, 'committed');
  assert.equal(head(desk, 'station'), stationHead);
  assert.equal(head(desk, 'dispatch'), scanCorrection(dispatchPatch).digest);
}));
