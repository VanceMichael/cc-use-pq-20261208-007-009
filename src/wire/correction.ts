import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { assertManifest, Entry, Footprint, integerIn, ISSUERS, KINDS, LIMITS, Manifest, WireError } from '../model';
import { crc32, Cursor, Writer } from './cursor';
import { decodePayload, encodePayload } from './payload';
import { decodeFrameBody, Issue } from './archive';

export const CORRECTION_MAGIC = Buffer.from('ICEC');
const VERSION = 1;
const FRAME_HEADER_BYTES = 18;
const DELETE_BYTES = 6;
const COMPRESSED = 1;
const DIGEST_BYTES = 64;

export interface CorrectionManifest extends Manifest {
  baselineDigest: string;
}

export interface CorrectionFrame {
  kind: 'upsert' | 'delete';
  frame: number;
  offset: number;
  wireBytes: number;
  item?: Entry;
  key?: number;
  type?: Entry['value']['kind'];
}

export interface CorrectionScan {
  manifest: CorrectionManifest;
  digest: string;
  frames: CorrectionFrame[];
  issues: Issue[];
  footprint: Footprint & { deletes: number };
}

export function correctionDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const HEX64 = /^[a-f0-9]{64}$/u;

function assertCorrectionManifest(manifest: CorrectionManifest): void {
  assertManifest(manifest);
  if (typeof manifest.baselineDigest !== 'string' || !HEX64.test(manifest.baselineDigest)) {
    throw new WireError('baseline-digest', '原交接指纹无效');
  }
}

function writeHeader(writer: Writer, manifest: CorrectionManifest, upserts: number, deletes: number): void {
  assertCorrectionManifest(manifest);
  writer.add(CORRECTION_MAGIC);
  writer.u8(VERSION);
  writer.u8(ISSUERS.indexOf(manifest.issuer));
  writer.u32(manifest.cycle);
  writer.text(manifest.district);
  writer.add(Buffer.from(manifest.baselineDigest, 'ascii'));
  writer.u16(upserts);
  writer.u16(deletes);
}

export interface CorrectionChange {
  item?: Entry;
  remove?: { kind: Entry['value']['kind']; key: number };
}

export function encodeCorrection(
  manifest: CorrectionManifest,
  changes: CorrectionChange[],
  compress = true,
): Buffer {
  const upserts = changes.filter(change => change.item).map(change => change.item as Entry);
  const deletes = changes
    .filter(change => change.remove)
    .map(change => change.remove as NonNullable<CorrectionChange['remove']>);
  if (upserts.length + deletes.length !== changes.length) {
    throw new WireError('correction-change', '更正记录需要写入项或删除项');
  }
  if (upserts.length > LIMITS.frames || deletes.length > LIMITS.frames) {
    throw new WireError('frame-count', '更正记录数超出上限');
  }
  const writer = new Writer();
  writeHeader(writer, manifest, upserts.length, deletes.length);
  let totalSize = writer.finish().length;
  let expanded = 0;
  for (const entry of upserts) {
    const raw = encodePayload(entry);
    expanded += raw.length;
    if (raw.length > LIMITS.expandedFrameBytes || expanded > LIMITS.expansionPerArchive) {
      throw new WireError('expanded-size', '展开体积超出上限');
    }
    const candidate = compress ? deflateRawSync(raw, { level: 6 }) : raw;
    const compressed = candidate.length < raw.length;
    const payload = compressed ? candidate : raw;
    totalSize += FRAME_HEADER_BYTES + payload.length;
    if (payload.length > LIMITS.storedFrameBytes || totalSize > LIMITS.archiveBytes) {
      throw new WireError('stored-size', '存储体积超出上限');
    }
    writer.u8(KINDS.indexOf(entry.value.kind));
    writer.u8(compressed ? COMPRESSED : 0);
    writer.u32(entry.key);
    writer.u32(payload.length);
    writer.u32(raw.length);
    writer.u32(crc32(payload));
    writer.add(payload);
  }
  for (const removal of deletes) {
    totalSize += DELETE_BYTES;
    if (totalSize > LIMITS.archiveBytes) throw new WireError('stored-size', '存储体积超出上限');
    writer.u8(KINDS.indexOf(removal.kind));
    writer.u32(removal.key);
    writer.u8(0);
  }
  return writer.finish();
}

function readHeader(input: Cursor): [CorrectionManifest, number, number] {
  if (!input.take(CORRECTION_MAGIC.length).equals(CORRECTION_MAGIC)) {
    throw new WireError('magic', '更正包标记无效');
  }
  if (input.u8() !== VERSION) throw new WireError('version', '更正包版本不受支持');
  const issuer = ISSUERS[input.u8()];
  const cycle = input.u32();
  const labelBytes = input.u16();
  if (!issuer || labelBytes > 24) throw new WireError('manifest', '来源类型或区段长度无效');
  const district = input.utf8(labelBytes);
  if (input.remaining < DIGEST_BYTES + 4) throw new WireError('truncated', '更正包头未完整到达');
  const baselineDigest = input.take(DIGEST_BYTES).toString('ascii');
  const upsertCount = input.u16();
  const deleteCount = input.u16();
  const manifest = { district, issuer, cycle, baselineDigest };
  assertCorrectionManifest(manifest);
  if (upsertCount + deleteCount > LIMITS.frames) throw new WireError('frame-count', '更正记录数超出上限');
  return [manifest, upsertCount, deleteCount];
}

export function scanCorrection(bytes: Buffer): CorrectionScan {
  if (bytes.length > LIMITS.archiveBytes) throw new WireError('archive-size', '归档体积超出上限');
  const input = new Cursor(bytes);
  const [manifest, upsertCount, deleteCount] = readHeader(input);
  const result: CorrectionScan = {
    manifest,
    digest: correctionDigest(bytes),
    frames: [],
    issues: [],
    footprint: { bytes: bytes.length, expandedBytes: 0, acceptedBytes: 0, frames: 0, deletes: 0 },
  };
  const pushIssue = (frame: number, offset: number, code: string, message: string, terminal: boolean, key?: number): void => {
    result.issues.push({ frame, offset, key, code, message, terminal });
  };
  for (let index = 0; index < upsertCount; index += 1) {
    const offset = input.consumed;
    if (input.remaining < FRAME_HEADER_BYTES) {
      pushIssue(index, offset, 'frame-header', '更正记录头未完整到达', true);
      return result;
    }
    const kind = KINDS[input.u8()];
    const flags = input.u8();
    const key = input.u32();
    const stored = input.u32();
    const expanded = input.u32();
    const checksum = input.u32();
    if (stored > input.remaining) {
      pushIssue(index, offset, 'frame-truncated', '更正记录体未完整到达', true, key);
      return result;
    }
    const payload = input.take(stored);
    result.footprint.frames += 1;
    try {
      if (!kind || stored > LIMITS.storedFrameBytes) {
        throw new WireError('frame-format', '记录类型或记录体积不受支持');
      }
      if (crc32(payload) !== checksum) throw new WireError('checksum', '记录校验失败');
      if (expanded > LIMITS.expandedFrameBytes || result.footprint.expandedBytes + expanded > LIMITS.expansionPerArchive) {
        throw new WireError('expansion-budget', '归档展开体积余量不足');
      }
      result.footprint.expandedBytes += expanded;
      const item = decodePayload(kind, key, decodeFrameBody(payload, flags, expanded));
      const wireBytes = FRAME_HEADER_BYTES + stored;
      result.frames.push({ kind: 'upsert', frame: index, offset, wireBytes, item, key, type: kind });
      result.footprint.acceptedBytes += wireBytes;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      pushIssue(index, offset, error instanceof WireError ? error.code : 'value', error.message, false, key);
    }
  }
  for (let index = 0; index < deleteCount; index += 1) {
    const frame = upsertCount + index;
    const offset = input.consumed;
    if (input.remaining < DELETE_BYTES) {
      pushIssue(frame, offset, 'delete-truncated', '删除记录未完整到达', true);
      return result;
    }
    const kind = KINDS[input.u8()];
    const key = input.u32();
    const reserved = input.u8();
    try {
      if (!kind || reserved !== 0) throw new WireError('delete-format', '删除记录格式无效');
      if (!integerIn(key, 1, 0xffffffff)) throw new WireError('value', '删除记录编号无效');
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      pushIssue(frame, offset, error instanceof WireError ? error.code : 'value', error.message, false, key);
    }
    result.frames.push({ kind: 'delete', frame, offset, wireBytes: DELETE_BYTES, key, type: kind });
    result.footprint.deletes += 1;
    result.footprint.acceptedBytes += DELETE_BYTES;
  }
  if (!result.issues.some(issue => issue.terminal) && input.remaining > 0) {
    pushIssue(upsertCount + deleteCount, input.consumed, 'archive-tail', '更正包尾部存在额外字节', true);
  }
  return result;
}

export function isCorrection(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(CORRECTION_MAGIC);
}
