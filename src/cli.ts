import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Entry, InputError, isIssuer, Issuer, LIMITS } from './model';
import { Journal } from './desk/journal';
import { receive } from './desk/import';
import { briefing, exportCycle } from './desk/release';
import { compareCycles } from './desk/delta';
import { planHandover } from './desk/correction';
import { handover } from './fixtures';
import { scanArchive } from './wire/archive';
import { isCorrection, scanCorrection } from './wire/correction';

const usage = [
  '海冰交接台',
  'fixture OUT                  写入一组离线示例归档',
  'inspect FILE                 查看清单、有效记录及记录错误',
  'receive DESK FILE            接收归档或更正包并产生回执',
  'brief DESK DISTRICT [MINUTE]  查询指定或最近周期的航迹通告',
  'export DESK DISTRICT ISSUER OUT [MINUTE]  输出单一来源归档',
  'plan DESK DISTRICT ISSUER CYCLE CURRENT_JSON BASELINE_DIGEST OUT  按半量规则计划更正或全量交接',
  'compare DESK DISTRICT FROM TO 比较交接周期及冰量变化',
  'receipts DESK                查看已处理的归档回执',
].join('\n');

export function readArchive(path: string): Buffer {
  const descriptor = openSync(path, 'r');
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > LIMITS.archiveBytes) {
      throw new InputError('归档应是预算以内的普通文件');
    }
    const bytes = readFileSync(descriptor);
    if (bytes.length > LIMITS.archiveBytes) throw new InputError('归档读取后超出预算');
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function expect(args: string[], minimum: number, maximum = minimum): void {
  if (args.length < minimum || args.length > maximum || args.some(value => value.length === 0)) {
    throw new InputError('命令参数数量无效，请查看帮助');
  }
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function run(args: string[]): number {
  const [command, ...values] = args;
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(usage + '\n');
    return 0;
  }
  switch (command) {
    case 'fixture': {
      expect(values, 1);
      mkdirSync(values[0], { recursive: true });
      const written: string[] = [];
      for (const item of handover()) {
        const path = join(values[0], item.name);
        writeFileSync(path, item.bytes, { flag: 'wx' });
        written.push(path);
      }
      print({ files: written });
      return 0;
    }
    case 'inspect': {
      expect(values, 1);
      const bytes = readArchive(values[0]);
      if (isCorrection(bytes)) {
        const scan = scanCorrection(bytes);
        print({
          kind: 'correction', manifest: scan.manifest, digest: scan.digest,
          footprint: scan.footprint,
          frames: scan.frames.map(frame => ({
            frame: frame.frame, action: frame.kind, key: frame.key, type: frame.type,
          })),
          issues: scan.issues,
        });
        return scan.issues.some(issue => issue.terminal) ? 2 : 0;
      }
      const scan = scanArchive(bytes);
      print({
        kind: 'archive', manifest: scan.manifest, digest: scan.digest, footprint: scan.footprint,
        frames: scan.entries.map(({ item, frame, offset }) => ({ kind: item.value.kind, key: item.key, frame, offset })),
        issues: scan.issues,
      });
      return scan.issues.some(issue => issue.terminal) ? 2 : 0;
    }
    case 'receive': {
      expect(values, 2);
      const result = receive(new Journal(values[0]), readArchive(values[1]));
      print(result);
      return result.state === 'invalid' || result.state === 'blocked' ? 2 : 0;
    }
    case 'brief': {
      expect(values, 2, 3);
      const result = briefing(new Journal(values[0]), values[1], values[2] === undefined ? undefined : Number(values[2]));
      print(result ?? { district: values[1], message: '没有已接收周期' });
      return result ? 0 : 3;
    }
    case 'export': {
      expect(values, 4, 5);
      const [desk, district, source, output, minute] = values;
      if (!isIssuer(source)) throw new InputError('交接来源类型无效');
      const bytes = exportCycle(new Journal(desk), district, source, minute === undefined ? undefined : Number(minute));
      writeFileSync(output, bytes, { flag: 'wx' });
      print({ path: output, bytes: bytes.length });
      return 0;
    }
    case 'compare':
      expect(values, 4);
      print(compareCycles(new Journal(values[0]), values[1], Number(values[2]), Number(values[3])));
      return 0;
    case 'plan': {
      expect(values, 7);
      const [desk, district, source, cycleText, currentPath, baselineDigest, output] = values;
      if (!isIssuer(source)) throw new InputError('交接来源类型无效');
      const cycle = Number(cycleText);
      if (!/^[1-9][0-9]{0,9}$/u.test(cycleText)) throw new InputError('周期分钟无效');
      const current = JSON.parse(readFileSync(currentPath, 'utf8')) as Entry[];
      if (!Array.isArray(current)) throw new InputError('当前记录应为条目数组');
      const ledger = new Journal(desk).view();
      const snapshot = ledger.cycles.find(item => item.district === district && item.cycle === cycle);
      const baselineEntries = (snapshot?.entries ?? [])
        .filter(item => item.issuer === source)
        .map(item => item.entry);
      const plan = planHandover({
        manifest: { district, issuer: source as Issuer, cycle },
        baselineEntries,
        currentEntries: current,
        baselineDigest,
      });
      writeFileSync(output, plan.bytes, { flag: 'wx' });
      print({
        mode: plan.mode, reason: plan.reason, path: output,
        bytes: plan.bytes.length, fullBytes: plan.fullBytes.length,
        correctionBytes: plan.correctionBytes.length,
        changes: plan.changes.map(change => change.remove
          ? { action: 'delete', ...change.remove }
          : { action: 'upsert', key: change.item?.key, kind: change.item?.value.kind }),
      });
      return 0;
    }
    case 'receipts':
      expect(values, 1);
      print(new Journal(values[0]).view().receipts);
      return 0;
    default:
      throw new InputError('命令无效，请查看帮助');
  }
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(message + '\n');
    process.exitCode = 2;
  }
}

