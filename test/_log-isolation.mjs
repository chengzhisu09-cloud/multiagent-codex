// test/_log-isolation.mjs — 在任何测试模块加载 store.js 之前把日志目录指到临时目录。
//
// 为什么需要它：store.js:56 的 LOG_ROOT = process.env.DSH_MULTIAGENT_LOG_DIR || 'D:\\work-0\\工程日志\\projects'，
// 而 ESM 的静态 import 会先于测试文件顶层的 process.env 赋值执行，所以在文件里改 env 来不及。
// Node 24 的 --import 预加载能抢在测试模块之前跑，这是唯一干净的做法。
//
// 历史原因：这个缺口存在期间，每跑一次测试就往生产日志目录写一个测试工程，
// 累积了 4295 个垃圾 jsonl（3.37 MB），还把 新桥-prj_xinqiao.jsonl 写到 4034 行 / 718 KB。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

if (!process.env.DSH_MULTIAGENT_LOG_DIR) {
  const d = mkdtempSync(join(tmpdir(), 'dsh-ma-test-logs-'));
  process.env.DSH_MULTIAGENT_LOG_DIR = d;
  process.on('exit', () => {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  });
}