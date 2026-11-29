/**
 * fish-eye 测试样本运行器（T02 / T03 用）
 *
 * 目的：把「某条视频的某一段」固定成一个可重复跑的样本。每次改算法，跑同一个
 * 样本、同样的参数，才能比。不许拿不同视频的帧数互相对照（片段内容不同，帧数本来就不同）。
 *
 * 用法：
 *   node tests/run-sample.mjs --id T02 --bv BV11Hsy6AETC --from 120 --seconds 12
 *   node tests/run-sample.mjs --id T03 --bv ep779775 --from 759 --seconds 19 --th 5
 *
 * 它会：
 *   1. 连上已经开着的播放窗（CDP 9333），把 currentTime 拨到 --from
 *   2. 调 src/watch-frames.mjs 抓 --seconds 秒
 *   3. 把结果（含每跳的 d / bg / br / flat / 留没留）写到 tests/baselines/<id>.json
 *
 * 前置条件：播放窗开着（Edge 带 --remote-debugging-port=9333），页面上有 <video>。
 * 本脚本不改任何算法参数，只负责「固定场景 + 固定参数 + 存档」。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] != null ? args[i + 1] : dflt;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const id = String(arg('id', 'T00'));
const bv = String(arg('bv', ''));
const from = Number(arg('from', 0));
const seconds = Number(arg('seconds', 12));

// 会原样透传给 watch-frames 的参数（只放这些；其余走参数文件）
const PASSTHROUGH = ['th', 'scan', 'bg-move', 'min-gap', 'fast-min-gap', 'force-gap', 'max-grids', 'seconds'];
const extra = [];
const params = {};
for (const key of PASSTHROUGH) {
  const value = arg(key);
  if (value != null && key !== 'seconds') {
    extra.push(`--${key}`, String(value));
    params[key] = Number(value);
  }
}

const SCRIPT = path.resolve(import.meta.dirname, '..', 'src', 'watch-frames.mjs');
const OUT_DIR = path.resolve(import.meta.dirname, 'baselines');

async function connectPage() {
  const list = await (await fetch('http://127.0.0.1:9333/json', { signal: AbortSignal.timeout(4000) })).json();
  const page = list.find((t) => t.type === 'page' && /bilibili\.com/.test(String(t.url || '')))
    || list.find((t) => t.type === 'page');
  if (!page?.webSocketDebuggerUrl) throw new Error('找不到播放页（CDP 9333 上没有 bilibili 页面）');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true });
    setTimeout(() => rej(new Error('CDP 连接超时')), 5000);
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    try {
      const m = JSON.parse(String(e.data));
      const cb = pending.get(m.id);
      if (cb) { pending.delete(m.id); cb(m); }
    } catch {}
  });
  const call = (method, p, timeoutMs = 15000) => new Promise((resolve) => {
    const i = ++seq;
    const timer = setTimeout(() => { pending.delete(i); resolve(null); }, timeoutMs);
    pending.set(i, (m) => { clearTimeout(timer); resolve(m); });
    ws.send(JSON.stringify({ id: i, method, params: p }));
  });
  const evaluate = async (expression) => {
    const m = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return m?.result?.result?.value;
  };
  return { ws, evaluate, pageUrl: page.url };
}

const main = async () => {
  if (!bv) throw new Error('必须给 --bv（视频或番剧的集号）');
  const { ws, evaluate, pageUrl } = await connectPage();

  // ① 确认页面确实是这条片（防止跑成别的）
  const onPage = String(pageUrl).includes(bv);
  if (!onPage) console.warn(`⚠️ 当前页面不是 ${bv}（是 ${pageUrl}）——结果会记在 ${bv} 名下，先确认一下`);

  // ② 播到指定位置并放起来
  // ② 起点交给抓帧脚本自己控制（--from）：它负责 seek、等播放器真的出画面、再开始计时。
  //    调用方这边只确认页面没跑偏。（2026-11-26：原来在这里 seek，起点会随等待时间
  //    漂移，同一段两次跑出 6 帧 vs 5 帧，那样没法当基准。）
  ws.close();
  console.log(`页面：${pageUrl}`);

  // ③ 跑抓帧
  const startedAt = new Date();
  const raw = await new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, '--json', '--seconds', String(seconds), '--from', String(from), ...extra],
      { maxBuffer: 32 * 1024 * 1024, timeout: (seconds + 120) * 1000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => resolve(String(stdout || '')),
    );
  });
  const lines = raw.trim().split('\n').filter(Boolean);
  let result = null;
  try { result = JSON.parse(lines[lines.length - 1]); } catch {}
  if (!result) throw new Error(`抓帧脚本没有返回 JSON：${raw.slice(0, 300)}`);

  // ④ 存档
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const record = {
    id,
    bv,
    from,
    seconds,
    params,
    pageUrl,
    ranAt: startedAt.toISOString(),
    summary: {
      bv: result.bv,
      from: result.from,
      to: result.to,
      frames: result.frames,
      grids: (result.grids || []).length,
      cuts: result.cuts,
      forces: result.forces,
      scanned: result.scanned,
      bytes: (result.grids || []).reduce((s, g) => s + (g.bytes || 0), 0),
      gridFiles: (result.grids || []).map((g) => g.file),
      gridTimes: (result.grids || []).map((g) => g.times),
      note: result.note,
    },
    samples: result.bgSamples || [],
  };
  const file = path.join(OUT_DIR, `${id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');

  console.log('');
  console.log(`样本 ${id} 跑完：${result.frames} 帧 / ${record.summary.grids} 张图 / ${record.summary.bytes} 字节`);
  console.log(`起点 ${result.from}s → 终点 ${result.to}s，cuts=${result.cuts} forces=${result.forces}`);
  console.log(`存档：${file}`);
  if (record.samples.length) {
    const kept = record.samples.filter((s) => s.k);
    const skipped = record.samples.filter((s) => !s.k);
    const stat = (arr, key) => {
      if (!arr.length) return 'n/a';
      const v = arr.map((x) => x[key]).filter((x) => typeof x === 'number').sort((a, b) => a - b);
      return `中位 ${v[Math.floor(v.length / 2)]}（${v[0]}~${v[v.length - 1]}）`;
    };
    console.log('');
    console.log(`  留下 ${kept.length} 跳：d ${stat(kept, 'd')} / bg ${stat(kept, 'bg')} / br ${stat(kept, 'br')}`);
    console.log(`  跳过 ${skipped.length} 跳：d ${stat(skipped, 'd')} / bg ${stat(skipped, 'bg')} / br ${stat(skipped, 'br')}`);
  }
};

main().catch((e) => {
  console.error(`失败：${e?.message ?? e}`);
  process.exitCode = 1;
});
