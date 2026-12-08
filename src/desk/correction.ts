import { compareEntries, Entry, InputError, LIMITS, Manifest, sameEntry, validDistrict } from '../model';
import { Issue } from '../wire/archive';
import { CorrectionChange, CorrectionScan, encodeCorrection } from '../wire/correction';
import { encodeArchive } from '../wire/archive';
import { admit, allowed, Cycle, Decision, entryID, SourcedEntry } from './admission';

export interface CorrectionOutcome {
  next: Cycle;
  decisions: Decision[];
  issues: Issue[];
  blocked: boolean;
}

function decision(frame: CorrectionScan['frames'][number], action: Decision['action'], reason: string): Decision {
  return {
    frame: frame.frame,
    key: frame.key ?? 0,
    kind: frame.type ?? 'tile',
    action,
    reason,
  };
}

function syntheticScan(scan: CorrectionScan) {
  const upsertCount = scan.frames.filter(frame => frame.kind === 'upsert').length;
  return {
    manifest: { district: scan.manifest.district, issuer: scan.manifest.issuer, cycle: scan.manifest.cycle },
    digest: scan.digest,
    entries: scan.frames
      .filter(frame => frame.kind === 'upsert' && frame.item)
      .map(frame => ({ item: frame.item as Entry, frame: frame.frame, offset: frame.offset, wireBytes: frame.wireBytes })),
    issues: scan.issues.filter(issue => issue.frame < upsertCount),
    footprint: scan.footprint,
  };
}

// 删除主体后，仍引用它的航迹或通告失去依据，一并撤出但不做旧版回退。
function reconcileAfterDelete(current: Map<string, SourcedEntry>, decisions: Decision[], baseFrame: number): void {
  for (const [id, record] of [...current]) {
    const entry = record.entry;
    if (entry.value.kind === 'track' && !current.has('tile/' + entry.value.tileKey)) {
      current.delete(id);
      decisions.push({ frame: baseFrame, key: entry.key, kind: 'track', action: 'removed', reason: '所引网格已被更正删除' });
    }
  }
  for (const [id, record] of [...current]) {
    const entry = record.entry;
    if (entry.value.kind !== 'advisory') continue;
    if (!current.has('tile/' + entry.value.tileKey) || !current.has('track/' + entry.value.trackKey)) {
      current.delete(id);
      decisions.push({ frame: baseFrame, key: entry.key, kind: 'advisory', action: 'removed', reason: '所引网格或航迹已被更正删除' });
    }
  }
}

export function applyCorrection(scan: CorrectionScan, prior: Cycle): CorrectionOutcome {
  if (scan.manifest.district !== prior.district || scan.manifest.cycle !== prior.cycle) {
    throw new RangeError('更正包与工作周期不一致');
  }
  const decisions: Decision[] = [];
  const issues: Issue[] = [...scan.issues];
  if (issues.some(issue => issue.terminal)) {
    return { next: prior, decisions, issues, blocked: true };
  }
  const upsertFrames = scan.frames.filter(frame => frame.kind === 'upsert');
  // 写入项沿用全量归档同一套来源权限、修订优先级与依赖核对。
  const merged = admit(syntheticScan(scan), prior);
  if (merged.blocked.some(issue => issue.terminal)) {
    return { next: prior, decisions: merged.decisions, issues: [...issues, ...merged.blocked], blocked: true };
  }
  decisions.push(...merged.decisions);
  const current = new Map(merged.next.entries.map(record => [entryID(record.entry), record]));
  const permissions = allowed[scan.manifest.issuer];
  let maxFrame = upsertFrames.length;
  for (const frame of scan.frames) {
    if (frame.kind !== 'delete') continue;
    maxFrame = Math.max(maxFrame, frame.frame);
    if (!frame.type || frame.key === undefined) continue;
    const id = frame.type + '/' + frame.key;
    if (!permissions.has(frame.type)) {
      decisions.push(decision(frame, 'withheld', '来源权限不包括此记录类型'));
      continue;
    }
    const existing = current.get(id);
    if (!existing) {
      decisions.push(decision(frame, 'duplicate', '删除目标在当前区段中不存在'));
      continue;
    }
    if (existing.issuer !== scan.manifest.issuer) {
      decisions.push(decision(frame, 'withheld', '删除目标由其他来源登记，本来源无权删除'));
      continue;
    }
    current.delete(id);
    decisions.push(decision(frame, 'removed', '按更正删除记录'));
  }
  reconcileAfterDelete(current, decisions, maxFrame);
  if (current.size > LIMITS.frames) {
    issues.push({ offset: 0, frame: 0, code: 'cycle-capacity', terminal: true, message: '合并超出周期记录上限' });
    return { next: prior, decisions, issues, blocked: true };
  }
  const entries = [...current.values()].sort((a, b) => compareEntries(a.entry, b.entry));
  return {
    next: { ...prior, entries },
    decisions: decisions.sort((a, b) => a.frame - b.frame),
    issues,
    blocked: false,
  };
}

export interface HandoverPlan {
  mode: 'correction' | 'full';
  reason: string;
  bytes: Buffer;
  fullBytes: Buffer;
  correctionBytes: Buffer;
  changes: CorrectionChange[];
}

// 以发送方自己的上一版记录为基线计算差异；仅当更正包不超过同样结果全量重发的一半时才发更正。
export function planHandover(options: {
  manifest: Manifest;
  baselineEntries: Entry[];
  currentEntries: Entry[];
  baselineDigest: string;
  compress?: boolean;
}): HandoverPlan {
  const { manifest, baselineEntries, currentEntries, baselineDigest, compress = true } = options;
  if (!validDistrict(manifest.district)) throw new InputError('区段编号无效');
  const before = new Map(baselineEntries.map(entry => [entryID(entry), entry]));
  const after = new Map(currentEntries.map(entry => [entryID(entry), entry]));
  const changes: CorrectionChange[] = [];
  for (const [id, entry] of after) {
    const previous = before.get(id);
    if (!previous || !sameEntry(previous, entry)) changes.push({ item: entry });
  }
  for (const [id, entry] of before) {
    if (!after.has(id)) changes.push({ remove: { kind: entry.value.kind, key: entry.key } });
  }
  const fullBytes = encodeArchive(manifest, currentEntries, compress);
  const correctionManifest = { ...manifest, baselineDigest };
  const correctionBytes = changes.length
    ? encodeCorrection(correctionManifest, changes, compress)
    : encodeCorrection(correctionManifest, [], compress);
  if (changes.length > 0 && correctionBytes.length * 2 <= fullBytes.length) {
    return {
      mode: 'correction',
      reason: '相邻两轮仅少量观测变更，更正发送量不超过全量重发的一半',
      bytes: correctionBytes,
      fullBytes,
      correctionBytes,
      changes,
    };
  }
  return {
    mode: 'full',
    reason: changes.length === 0 ? '两轮记录没有差异' : '更正体积未达到全量重发的一半以内，改用全量重发',
    bytes: fullBytes,
    fullBytes,
    correctionBytes,
    changes,
  };
}
