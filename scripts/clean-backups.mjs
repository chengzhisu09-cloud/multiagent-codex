#!/usr/bin/env node
// MARK:clean-backups — 扫描 <stateDir>/state.json.bak-*，打包成 <stateDir>/archive/backups-YYYY-MM.tar.gz，
// 校验落盘成功后删除原 .bak 文件；支持 --dry-run 只看不动、--dir <path> 指定目录。
import { readdir, readFile, writeFile, stat, mkdir, unlink, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { gzipSync } from 'node:zlib';

function parseArgs(argv) {
  let dryRun = false;
  let dir = process.env.DSH_MULTIAGENT_STATE_DIR || join(homedir(), '.dsh', 'multiagent');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') dryRun = true;
    else if (a === '--dir' && argv[i + 1]) { dir = resolve(argv[++i]); }
    else if (a.startsWith('--dir=')) { dir = resolve(a.slice(6)); }
  }
  return { dryRun, dir };
}

function buildTarHeader(name, size, mtimeSec) {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 100) throw new Error(`tar entry name too long (>100B): ${name}`);
  nameBuf.copy(header, 0);
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write(Math.max(0, Math.floor(mtimeSec)).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

function packTarGz(entries) {
  const chunks = [];
  for (const { name, data, mtimeSec } of entries) {
    chunks.push(buildTarHeader(name, data.length, mtimeSec));
    chunks.push(data);
    const rem = data.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

async function pickArchivePath(archiveDir, ym) {
  const basePath = join(archiveDir, `backups-${ym}.tar.gz`);
  const exists = await access(basePath).then(() => true, () => false);
  if (!exists) return basePath;
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return join(archiveDir, `backups-${ym}-${stamp}.tar.gz`);
}

async function main() {
  const { dryRun, dir } = parseArgs(process.argv.slice(2));
  const files = (await readdir(dir).catch(() => []))
    .filter((f) => /^state\.json\.bak-/.test(f))
    .sort();

  if (files.length === 0) {
    console.log(`[clean-backups] 目录 ${dir} 下没有 state.json.bak-* 文件。`);
    return;
  }

  const entries = [];
  let totalBytes = 0;
  for (const name of files) {
    const full = join(dir, name);
    const st = await stat(full);
    if (!st.isFile()) continue;
    const data = await readFile(full);
    totalBytes += data.length;
    entries.push({ name, full, data, mtimeSec: st.mtimeMs / 1000 });
  }

  const ym = new Date().toISOString().slice(0, 7);
  const archiveDir = join(dir, 'archive');
  const outPath = await pickArchivePath(archiveDir, ym);
  const gzBuf = packTarGz(entries);

  const origKB = (totalBytes / 1024).toFixed(1);
  const gzKB = (gzBuf.length / 1024).toFixed(1);

  if (dryRun) {
    console.log(`[clean-backups] --dry-run（只看不动）`);
    console.log(`目标目录：${dir}`);
    console.log(`预计归档：${outPath}`);
    for (const e of entries) {
      console.log(`  - ${e.name} (${(e.data.length / 1024).toFixed(1)} KB)`);
    }
    console.log(`预计打包 ${entries.length} 个文件，共 ${origKB} KB → ${gzKB} KB（未写入、未删除原文件）`);
    return;
  }

  await mkdir(archiveDir, { recursive: true });
  await writeFile(outPath, gzBuf);
  const written = await stat(outPath);
  if (!written.isFile() || written.size !== gzBuf.length) {
    throw new Error(`archive verification failed: ${outPath}`);
  }

  for (const e of entries) {
    await unlink(e.full);
  }
  console.log(`打包了 ${entries.length} 个文件，共 ${origKB} KB → ${gzKB} KB（归档：${outPath}）`);
}

main().catch((err) => {
  console.error('[clean-backups] 失败:', err?.message || err);
  process.exitCode = 1;
});
