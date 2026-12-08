import { InputError, LIMITS, Manifest, WireError } from '../model';
import { archiveDigest, Scan, scanArchive } from '../wire/archive';
import { correctionDigest, CorrectionScan, isCorrection, scanCorrection } from '../wire/correction';
import { admit, emptyCycle } from './admission';
import { applyCorrection } from './correction';
import { addReceipt, advanceStream, getStreamHead, Journal, Receipt, storeCycle } from './journal';
export type ReceiveResult =
  | { state: 'invalid'; digest: string; code: string; message: string }
  | { state: 'duplicate' | 'committed' | 'blocked'; receipt: Receipt };

function archiveReceipt(scan: Scan, now: Date, output: ReturnType<typeof admit>): Receipt {
  return {
    digest: scan.digest,
    district: scan.manifest.district,
    cycle: scan.manifest.cycle,
    issuer: scan.manifest.issuer,
    kind: 'archive',
    state: output.blocked.some(issue => issue.terminal) ? 'blocked' : 'committed',
    decisions: output.decisions,
    issues: output.blocked,
    footprint: scan.footprint,
    receivedAt: now.toISOString(),
  };
}

function correctionReceipt(scan: CorrectionScan, now: Date, output: ReturnType<typeof applyCorrection>): Receipt {
  return {
    digest: scan.digest,
    district: scan.manifest.district,
    cycle: scan.manifest.cycle,
    issuer: scan.manifest.issuer,
    kind: 'correction',
    baselineDigest: scan.manifest.baselineDigest,
    state: output.blocked ? 'blocked' : 'committed',
    decisions: output.decisions,
    issues: output.issues,
    footprint: scan.footprint,
    receivedAt: now.toISOString(),
  };
}

function baselineIssue(scan: CorrectionScan, code: string, message: string) {
  return { offset: 0, frame: 0, key: undefined, code, message, terminal: true as const };
}

function receiveArchive(journal: Journal, bytes: Buffer, at: Date): ReceiveResult {
  let scan: Scan;
  try {
    scan = scanArchive(bytes);
  } catch (error) {
    if (error instanceof WireError || error instanceof InputError) {
      return {
        state: 'invalid',
        digest: archiveDigest(bytes),
        code: error instanceof WireError ? error.code : 'manifest',
        message: error.message,
      };
    }
    throw error;
  }
  return journal.edit<ReceiveResult>(ledger => {
    const saved = ledger.receipts.find(item => item.digest === scan.digest);
    if (saved) return { changed: false, result: { state: 'duplicate', receipt: saved } };
    const manifest: Manifest = scan.manifest;
    const current = getCycleOrEmpty(ledger, manifest);
    const result = admit(scan, current);
    const receipt = archiveReceipt(scan, at, result);
    if (receipt.state === 'committed' && receipt.decisions.some(i => i.action === 'retained')) {
      storeCycle(ledger, result.next);
    }
    if (receipt.state === 'committed') {
      advanceStream(ledger, manifest.district, manifest.issuer, manifest.cycle, {
        digest: scan.digest, kind: 'archive', updatedAt: at.toISOString(),
      });
    }
    addReceipt(ledger, receipt);
    return { changed: true, result: { state: receipt.state, receipt } };
  });
}

function getCycleOrEmpty(ledger: ReturnType<Journal['view']>, manifest: Manifest) {
  return ledger.cycles.find(item => item.district === manifest.district && item.cycle === manifest.cycle)
    ?? emptyCycle(manifest);
}

function receiveCorrection(journal: Journal, bytes: Buffer, at: Date): ReceiveResult {
  let scan: CorrectionScan;
  try {
    scan = scanCorrection(bytes);
  } catch (error) {
    if (error instanceof WireError || error instanceof InputError) {
      return {
        state: 'invalid',
        digest: correctionDigest(bytes),
        code: error instanceof WireError ? error.code : 'manifest',
        message: error.message,
      };
    }
    throw error;
  }
  return journal.edit<ReceiveResult>(ledger => {
    const saved = ledger.receipts.find(item => item.digest === scan.digest);
    if (saved) return { changed: false, result: { state: 'duplicate', receipt: saved } };
    const manifest = scan.manifest;
    // 原交接核对：基线指纹必须是本来源同区段同周期已接受链路上的当前头。
    const known = ledger.receipts.some(item => item.digest === manifest.baselineDigest
      && item.state === 'committed' && item.issuer === manifest.issuer);
    const head = getStreamHead(ledger, manifest.district, manifest.issuer, manifest.cycle);
    let output: ReturnType<typeof applyCorrection>;
    if (!known) {
      output = {
        next: getCycleOrEmpty(ledger, manifest),
        decisions: [],
        issues: [baselineIssue(scan, 'baseline-unknown', '原交接不在本台账，无法核实更正基线')],
        blocked: true,
      };
    } else if (!head || head.digest !== manifest.baselineDigest) {
      output = {
        next: getCycleOrEmpty(ledger, manifest),
        decisions: [],
        issues: [baselineIssue(scan, 'baseline-stale', '原交接与当前链路头不符，更正发生断点')],
        blocked: true,
      };
    } else {
      const current = getCycleOrEmpty(ledger, manifest);
      output = applyCorrection(scan, current);
    }
    const receipt = correctionReceipt(scan, at, output);
    if (receipt.state === 'committed') {
      const effective = receipt.decisions.some(d => d.action === 'retained' || d.action === 'removed');
      if (effective) {
        storeCycle(ledger, output.next);
        advanceStream(ledger, manifest.district, manifest.issuer, manifest.cycle, {
          digest: scan.digest, kind: 'correction', updatedAt: at.toISOString(),
        });
      }
    }
    addReceipt(ledger, receipt);
    return { changed: true, result: { state: receipt.state, receipt } };
  });
}

export function receive(journal: Journal, bytes: Buffer, at = new Date()): ReceiveResult {
  if (bytes.length > LIMITS.archiveBytes) {
    throw new InputError('收件归档超过四兆字节');
  }
  if (isCorrection(bytes)) return receiveCorrection(journal, bytes, at);
  return receiveArchive(journal, bytes, at);
}
