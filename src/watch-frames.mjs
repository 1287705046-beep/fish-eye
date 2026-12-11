// watch-frames.mjs —— 在已经打开的播放器页面里按「画面变化」抓帧，拼成宫格交出来。
//
// 不下载视频、不截屏、不碰播放器以外的窗口：连上 CDP，在页面里用 <video> + drawImage 取帧。
//
// 1) 每 scan 秒取一张 32×18 缩略图，和上一张算平均绝对差，本地打分（不花模型钱）。
// 2) 差异够大（换镜头/动作）就留一格；画面没怎么动就跳过，但每 force-gap 秒强制留一张兜底。
// 3) 攒满一格立刻交回 node 落盘——页面被导航清掉也不丢。
// 4) 跑满 seconds（默认 300）、攒满 max-grids 或播完就收尾，返回每张图的路径和每格的秒数。
//
// 宫格按内容自适应（--adapt 1，默认开）：
//   快剪（变化量中位数 ≥ 35）用 3×2 六格 1920×720；其余用 2×2 四格 1280×720。
//   1920×720 长边不缩、每格仍是 640×360，宿主那头也不用二次缩放；
//   1920×1080 的九宫格会被缩放器缩掉一成，作画细节掉一档，所以没上九格。
//   判据用「最近 6 跳的中位数」而不是「超阈值的次数」——快剪和慢片里都常有大量单点尖峰，
//   按次数判会把慢片误判成快剪（实测慢片 30% 的跳都 >35，中位只有 19）。带迟滞，不会来回翻。
//
// 窗口内挑最强（--pick-best 1，默认开）：
//   留一帧先画到一张待定的单格，min-gap 窗口里出现「比它强 1.5 倍」的一跳就把它换掉。
//   张数不变、不涨 token，只是让每一格放的是这段时间里最值的那一帧。
//
// 用法：node src/watch-frames.mjs [--seconds 300] [--th 20] [--scan 0.5] [--force-gap 20]
//                                [--cols 2] [--rows 2] [--max-grids 20] [--bv BVxxx] [--json]
//                                [--adapt 0|1] [--adapt-median 35] [--fast-cols 3] [--fast-rows 2]
//                                [--pick-best 0|1] [--best-ratio 1.5] [--adapt-force fast|slow]
// 环境变量：FISH_EYE_CDP_PORT（默认 9333）、FISH_EYE_FRAME_DIR（默认 ~/.cache/fish-eye）、FISH_EYE_WATCH_LOG、
//          FISH_EYE_TUNING（参数文件，默认 ~/.dsh/see-now/watch-tuning.json）
//
// th / scan / force-gap / max-grids 不给就用参数文件里的值 —— 那正是设置页「陪看」调的四个数。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import { readTuning } from './tuning.mjs';

/** 仓库根（scripts/ 就在它下面）。Node ≥22 才有 import.meta.dirname。 */
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TUNING = readTuning();
// ── 狂暴模式（2026-11-29 定：就是那个「冲刺」按钮的底子）─────────────────
// 参数文件里 rushArmed = true 时，这一次把所有闸门一起放开；跑完立刻落回 false ——
// 「播一次就自动关」靠这一条实现，不需要谁去点第二次。
// 开关由播放器面板和设置页两边写同一个文件（~/.dsh/see-now/watch-tuning.json）。
const RUSH_FILE = process.env.FISH_EYE_TUNING
  || path.join(os.homedir(), '.dsh', 'see-now', 'watch-tuning.json');
function rushArmedOnDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(RUSH_FILE, 'utf8'));
    return !!(raw && raw.rushArmed);
  } catch { return false; }
}
const RUSH = Number(arg('rush', 0)) !== 0 || rushArmedOnDisk();
// 放开哪几道：2026-11-29 实测（作画MAD 120~180 秒，60 秒一批）
//   默认闸门      → 47 帧 / 762KB
//   放开闸门      → 124 帧 / 2.28MB
// 再把格子缩到 540p（320×180），字节掉四成，一批能覆盖更长。
// 2026-11-30 第二次调（**「狂暴模式就是得狂，还管什么钱」**）：
//   实测中村豊 MAD 39 秒只留住 107 帧（2.74 帧/秒），而扫描是 10 次/秒 —— 七成被留帧闸删掉。
//   卡在两处：① minGap 0.5 秒 = 慢档 2 帧/秒的地板；② 快档进不去（要中位 diff ≥ 35 或相对
//   基线突涨 2.5 倍，持续高速的片子两条都够不着）。所以这里：
//     minGap 0.5 → 0.2（和快档地板一样，5 帧/秒）
//     th 15 → 8（内容闸也放开；同一张图那道 samePic 还在，重复格照样删）
//     bgMove → 0（关掉「背景没动就不留」—— 狂暴本来就是给一直在动的内容用的）
//     强制快档 + 不设字节上限（见下面 ADAPT_FORCE / MAX_BYTES）
if (RUSH) Object.assign(TUNING, {
  fastMinGap: 0.2, strongGap: 0.1, minGap: 0.2, maxGrids: 0, th: 8, bgMove: 0,
});
function disarmRush(note) {
  try {
    const raw = JSON.parse(fs.readFileSync(RUSH_FILE, 'utf8')) || {};
    if (!raw.rushArmed) return;
    raw.rushArmed = false;
    raw.rushLastAt = Date.now();
    if (note) raw.rushNote = String(note).slice(0, 120);
    fs.writeFileSync(RUSH_FILE, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    log('狂暴模式跑完，已自动关掉');
  } catch (e) { log(`狂暴开关没落回去：${e?.message ?? e}`); }
}
const PORT = Number(process.env.FISH_EYE_CDP_PORT) || 9333;
const HOME = os.homedir();
const FRAME_ROOT = process.env.FISH_EYE_FRAME_DIR || path.join(HOME, '.cache', 'fish-eye');
const LOG_FILE = process.env.FISH_EYE_WATCH_LOG || path.join(HOME, '.cache', 'fish-eye', 'guard.log');
// 心跳：看片守护（bili-player-guard）靠它判断「还有人在看吗」。超过 25 秒没摸就把视频按暂停。
// 2026-11-26 从运行版补过来——之前这份没有心跳，直接接 QQ 桥接会被守护反复掐。
const WATCH_HEARTBEAT = process.env.FISH_EYE_WATCH_HEARTBEAT || path.join(FRAME_ROOT, '.watching');
let lastBeatAt = 0;
function touchHeartbeat(bv) {
  const now = Date.now();
  if (now - lastBeatAt < 1500) return;
  lastBeatAt = now;
  try {
    fs.mkdirSync(path.dirname(WATCH_HEARTBEAT), { recursive: true });
    fs.writeFileSync(WATCH_HEARTBEAT, JSON.stringify({ at: now, bv: bv || '', pid: process.pid, by: 'fish-eye' }));
  } catch { /* 心跳写不进去也不能影响抓帧 */ }
}

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  if (v === undefined || String(v).startsWith('--')) return true;
  return v;
}

const seconds = Math.max(10, Math.min(900, Number(arg('seconds', 300)) || 300));
// 下面四项的默认值来自参数文件（设置页「陪看」分区 / 播放器左侧面板改的就是它）。
// 命令行显式给了就用命令行的 —— 脚本永远听调用方的。
const th = Math.max(1, Math.min(120, Number(arg('th', TUNING.th)) || TUNING.th));          // 变化阈值（亮度平均绝对差 0-255）
const scanSec = Math.max(0.2, Math.min(3, Number(arg('scan', TUNING.scan)) || TUNING.scan)); // 扫描间隔
const forceGapSec = Math.max(1, Math.min(120, Number(arg('force-gap', TUNING.forceGap)) || TUNING.forceGap)); // 兜底最长间隔
const loudSpike = Math.max(1.1, Math.min(10, Number(arg('loud-spike', 1.8)) || 1.8)); // 音量比基线高多少倍算'响了'
// 2026-11-26 修：原来写的是 `Number(arg('min-gap', 3)) || 3`，而 0 是 falsy，
// 于是 `--min-gap 0`（想表示「不留最小间隔」）会被悄悄改成 3 秒 —— 快剪调参时
// 这个 0 一直被吃掉，看到的现象是「明明传了 0，还是一秒多才一张」。
// max-grids 的 0（不限制张数）同理被吃成默认值。
const minGapArg = Number(arg('min-gap', TUNING.minGap));
// 2026-11-26 定：区间跟 tuning.mjs 的 TUNING_RANGE 对齐 —— 慢抓 1~10 秒、快剪 0.1~5 秒。
// 原来下限是 0、上限 30/10，数值能填到"整段不看"那种没意义的量级。
const minGapMs = Math.max(1, Math.min(10, Number.isFinite(minGapArg) ? minGapArg : TUNING.minGap)) * 1000; // 两次留帧至少隔多久
const cols = Math.max(1, Math.min(4, Number(arg('cols', 2)) || 2));           // 每张几列
const rows = Math.max(1, Math.min(4, Number(arg('rows', 2)) || 2));           // 每张几行
const perGrid = cols * rows;
const maxGridsArg = Number(arg('max-grids', TUNING.maxGrids));
const maxGrids = Math.max(0, Math.min(40, Number.isFinite(maxGridsArg) ? maxGridsArg : TUNING.maxGrids));

// ── 自适应宫格 + 窗口内挑最强（2026-11-25）──────────────────────────────────
// 两个都默认开；关掉就退回老行为（--adapt 0 / --pick-best 0）。
const ADAPT       = Number(arg('adapt', 1)) !== 0;
const ADAPT_MED   = Number(arg('adapt-median', 35)) || 35;
// 阈值 35 是三片实测定的（中位数）：作画MAD 49.1 / 剧情动画 19.0 / 综艺杂谈 5.0。
// 一开始拍脑袋用了 25，结果慢片 42% 的跳都超过 25，一跑就被判成快剪。
const FAST_COLS   = Math.max(1, Math.min(4, Number(arg('fast-cols', 3)) || 3));
const FAST_ROWS   = Math.max(1, Math.min(4, Number(arg('fast-rows', 2)) || 2));
const PICK_BEST   = Number(arg('pick-best', 1)) !== 0;
const BEST_RATIO  = Math.max(1, Math.min(5, Number(arg('best-ratio', 1.5)) || 1.5));
// 2026-11-30：狂暴模式直接钉死快档 —— 不判档就不会在「从头快到尾」的片子里掉回慢档
// （中村豊 MAD 实测：判据是中位 diff ≥ 35 / 相对基线突涨 2.5 倍，持续高速的内容两条都不满足）。
const ADAPT_FORCE = String(arg('adapt-force', RUSH ? 'fast' : '') || '');    // 测试用：fast / slow；狂暴时恒为 fast
// 快剪时加密度（2026-11-25）：留帧间隔 3s → fast-min-gap（默认 1s）；
// 扫描节拍 0.6s → fast-scan（默认 0.2s）。实测 node 每跳的往返会被播放器渲染挤，
// 请求 0.2 秒只能拿到约 0.44 秒/跳，但仍然比 0.62 秒快得多。慢片完全不受影响。
const fastMinGapArg = Number(arg('fast-min-gap', TUNING.fastMinGap));
// 2026-11-26 定：下限 0.2 秒、上限 5 秒。0.2 秒 = 5 帧/秒，已经是扫描节拍的极限；
// 再小（0.1 / 0）填了也没用 —— 那一刻根本没扫到新画面，只会让人以为能更密。
const FAST_MIN_GAP = Math.max(0.2, Math.min(5, Number.isFinite(fastMinGapArg) ? fastMinGapArg : TUNING.fastMinGap)) * 1000;
// 2026-11-26 加：快剪扫描节拍进参数文件（原来写死 0.2 秒）。这才是"最快能抓多密"的真上限 ——
// 留帧间隔（fast-min-gap）填得比它小没有意义，那一刻根本没扫到新画面。
const fastScanArg = Number(arg('fast-scan', TUNING.fastScan));
const FAST_SCAN_MS = Math.max(100, Math.min(1000, Number.isFinite(fastScanArg) ? fastScanArg : TUNING.fastScan) * 1000);
// 背景带门槛（2026-11-26 提的）：静对话里人物在动、背景纹丝不动，
// 全图平均会被大片静止背景拉低，同一张脸能拍七遍。实测（芙莉莲 9:51 段）：
// 跳过的帧 bg 中位 0.63、最大 10.7；真换镜头的帧 bg 最低 13.6 —— 2 这个门槛卡得住。
// 换镜头时背景必然跟着变，所以它不挡真变化；只挡「镜头没动、人在动」。
// 背景带门槛的默认值来自参数文件（设置页「陪看」分区那条「背景门槛」），命令行显式给了才覆盖。
// 注意 0 是合法值（=关掉背景门槛），不能用 `|| 默认值`，否则 0 会被悄悄吃掉。
const bgMoveArg = Number(arg('bg-move', TUNING.bgMove));
const BG_MOVE = Math.max(0, Math.min(50, Number.isFinite(bgMoveArg) ? bgMoveArg : TUNING.bgMove));
// ── B 版判据（2026-11-27 定）─────────────────────────────────────────
// 三个新判据，都是为了「该留的没被删」：
//   cut-spike    切镜判据：这一跳的变化 >= **局部基线**（最近 8 跳的中位）× 这个倍数，才算切镜。
//                为什么不直接用「th × 倍数」：实测 T03（芙莉莲 12:39 那段）开头 5 秒画面本来就
//                在剧烈动（d 15~42），按倍数算是「每跳都超阈值」，19 秒放了 19 帧。
//                切镜的特征不是「变化大」，是「相对刚才突然一大截」——所以跟局部基线比。
//   ham-same     「同一张图」的结构距离上限：与上一张留住的帧 dHash 距离 < 它就当同一张，删。
//                这一条把「刚留过、所以别留」从**时间**换成了**内容**——时间只是近似。
//   max-skip     空档上限：连续跳这么多张之后，下一张硬留（但结构没变的不硬留）。
//   strong-gap   切镜的冷却（毫秒）：再强也不许无限连拍。
//   hard-min     空档上限硬留时，距上次留帧的最小墙钟间隔（毫秒）。
// 2026-11-28（）：这几项以前写死成命令行默认值，设置页/播放器面板上调不到 ——
// 「设置」只覆盖了一半参数，等于调了也不一定有效。现在全部从参数文件取，命令行仍然优先。
// 单位：参数文件里 strongGap / hardMin 用「秒」（面板上好填），脚本内部用毫秒。
const cutSpikeArg = Number(arg('cut-spike', TUNING.cutSpike));
const CUT_SPIKE = Math.max(1.2, Math.min(10, Number.isFinite(cutSpikeArg) ? cutSpikeArg : TUNING.cutSpike));
const hamSameArg = Number(arg('ham-same', TUNING.hamSame));
const HAM_SAME = Math.max(0, Math.min(40, Number.isFinite(hamSameArg) ? hamSameArg : TUNING.hamSame));
const strongGapArg = Number(arg('strong-gap', TUNING.strongGap * 1000));
const STRONG_GAP = Math.max(0, Math.min(2000, Number.isFinite(strongGapArg) ? strongGapArg : TUNING.strongGap * 1000));
const maxSkipArg = Number(arg('max-skip', TUNING.maxSkip));
const MAX_SKIP = Math.max(1, Math.min(20, Number.isFinite(maxSkipArg) ? maxSkipArg : TUNING.maxSkip));
const hardMinArg = Number(arg('hard-min', TUNING.hardMin * 1000));
const HARD_MIN = Math.max(0, Math.min(10000, Number.isFinite(hardMinArg) ? hardMinArg : TUNING.hardMin * 1000));
// 2026-11-28 加：快剪不是「批次中位超过阈值」才进，而是**切镜当场触发、保持一小段**。
// 见 state.tick 里 hot 那段注释（实测 03:44 大旋转时还在慢档）。
const fastHoldArg = Number(arg('fast-hold', TUNING.fastHold));
const FAST_HOLD = Math.max(500, Math.min(15000, Number.isFinite(fastHoldArg) ? fastHoldArg * 1000 : TUNING.fastHold * 1000));
// 「大变化」相对阈值的倍数：到了就当刚发生过切镜，同样买一段快剪。
// 2.4 是拿 BV1hyWF61EnQ 那段定的：03:44 旋转时 d=206（阈值 19），平时 20~40 ——
// 1.8 倍太松（45 在正片里出现过几十次，等于全程快剪，实测 90 秒留了 69 格），
// 2.4 倍（≈46）只在真突兀的地方亮，旋转那几秒照样连着触发。
const HOT_RATIO = 2.4;
// 九格（2026-11-26 定，默认开）：两档都 3×3、短边 243，整图 1296×729。
// 1920×720 送进模型会被缩到约 1300 长边，每格 433×244；九格不缩、每格 432×243 ——
// 清晰度一样，一张多装 3 帧、字节还少两成。想退回老样子：--nine 0。
const NINE = Number(arg('nine', 1)) !== 0;
const PAGE_CFG = {
  adapt: ADAPT, adaptMedian: ADAPT_MED, fastCols: FAST_COLS, fastRows: FAST_ROWS,
  pickBest: PICK_BEST, bestRatio: BEST_RATIO, force: ADAPT_FORCE, fastMinGapMs: FAST_MIN_GAP,
  nine: NINE, bgMove: BG_MOVE,
  cutSpike: CUT_SPIKE, hamSame: HAM_SAME, strongGapMs: STRONG_GAP, maxSkip: MAX_SKIP, hardMinMs: HARD_MIN,
  fastHoldMs: FAST_HOLD, hotRatio: HOT_RATIO,
};
// 一张图一张图往外送，调用方（模型）用 base64 塞进一条消息里，太大会被静默丢掉而 ok 还是 true。
// 2.6MB 是实测的安全线（base64 后约 3.5MB）；六格 1920×720 一张约 140KB，到顶约 18 张。
// 2026-11-30：狂暴模式放到 40MB（「狂暴模式就是得狂，还管什么钱」）。
// 不给「无限」是因为一次 runaway（15 分钟 × 5 帧/秒 = 500 张宫格 ≈ 58MB）会把 MCP 进程撑爆，
// 那一下不是花不花钱的问题，是整段画面全丢。40MB 已经够狂，真撑不住时也只丢尾巴。
// 普通档仍然按 2.6MB 收，别把平时的消息撑爆。
const MAX_BYTES = RUSH
  ? 40_000_000
  : (Number(process.env.FISH_EYE_MAX_BYTES) > 0 ? Number(process.env.FISH_EYE_MAX_BYTES) : 2_600_000);
// ── 字幕条 + OCR（2026-11-24 定稿）─────────────────────────────────────────
// B站 大量视频的字幕是**烧在画面里**的：没有 <track>、没有 DOM、接口返回 0 条轨。
// 做法：每 --sub-gap 秒看一眼画面底部，变了就裁一条（反色二值化，白字变黑字白底），
// 抓完一次性批量交给 RapidOCR（本地跑、免费），拿回 [时间, 文本]。
// 实测（1080p 源）：有字的帧逐字正确、置信度 1.0；空帧靠 --sub-conf 过滤。
//
// 关掉：--sub-ocr 0。装了 OCR 才有文本，没装就只留画面宫格。
const SUB_OCR = Number(arg('sub-ocr', 1)) !== 0;
const subGapMs = Math.max(600, Math.min(10000, Number(arg('sub-gap', 1.5)) * 1000 || 1500));
// 2026-11-29（「要不还是降一点？」）：0.9 → 0.8。
// 改完预处理（灰度反色+裁紧）之后，0.9 会漏掉置信度 0.85~0.89 的真句
// （实测「我在提防趁這個空檔躲起來的費倫」就是 0.87 被拦），0.8 能收进来，
// 而这一档里没有出现整句乱码——乱码通常掉到 0.6 以下。
const subConf = Math.max(0, Math.min(1, Number.isFinite(Number(arg('sub-conf', 0.8))) ? Number(arg('sub-conf', 0.8)) : 0.8));
// 2026-11-29（③）：字幕自己采样 —— 多久看一次底部（毫秒）、两次存条之间至少隔多久。
// 这两个跟抓帧节拍脱钩：慢档 2.5 秒一跳、2 倍速时字幕只停 1 秒，靠抓帧节拍必然漏句。
const subPollArg = Number(arg('sub-poll', 300));
const SUB_POLL_MS = Math.max(150, Math.min(1500, Number.isFinite(subPollArg) ? subPollArg : 300));
const subMinGapArg = Number(arg('sub-min-gap', 500));
const SUB_MIN_GAP_MS = Math.max(200, Math.min(3000, Number.isFinite(subMinGapArg) ? subMinGapArg : 500));
PAGE_CFG.subPollMs = SUB_POLL_MS;
PAGE_CFG.subMinGapMs = SUB_MIN_GAP_MS;
PAGE_CFG.nineCellH = RUSH ? 180 : 243;
// ── 页面内连续取（2026-11-29 深夜试作，副本）────────────────────────────────
// 现在 node 每跳来一次 CDP（往返 0.43~0.5 秒），所以最快只有约 2 帧/秒。
// 这一版把「多久看一次」交给页面自己：页面里 setInterval 连续打分、判定、拼格，
// node 每隔 1 秒来取一批拼好的格子和记账。往返次数掉一个数量级。
// 另外 tick 原来有个硬门槛「视频时间差 < 0.3 秒就不算新画面」—— 那是给 node 节拍兜底的，
// 页面内跑的时候它就是 3.3 帧/秒的天花板，所以要放开（--min-dt）。
const INPAGE = RUSH ? Number(arg('inpage', 1)) !== 0 : Number(arg('inpage', 0)) !== 0;
const INPAGE_MS = Math.max(50, Math.min(1000, Number(arg('inpage-ms', 100)) || 100));
const inpDtArg = Number(arg('min-dt', 0));
PAGE_CFG.minDtMs = INPAGE
  ? Math.max(0, Math.min(300, Number.isFinite(inpDtArg) ? inpDtArg : 0))
  : 300;
const PY = process.env.FISH_EYE_PYTHON || 'python';

const wantBv = String(arg('bv', '') || '');
const asJson = process.argv.includes('--json');

// ── 弹幕（2026-11-27 定，方案 B）────────────────────────────────────
// 三条原则：
//   ① **不烧进画面**。弹幕压上去会挡脸、挡字幕，九格里的小字模型也读不清。它当「字幕」用：
//      一批跑完顺手拉这一段，过滤抽样之后作为一小段文字附在结果里。
//   ② **抽样不取热**。最热的往往是刷屏烂梗；按时间均匀撒，每批默认 20 条封顶。
//   ③ **落后 60 秒**。这是最重要的一条：她看到哪，弹幕才放到哪——「后面XX死了」「这集封神」
//      这类剧透就永远追不上她。没看过的番不至于被弹幕毁掉。
const DM_ON = Number(arg('danmaku', 1)) !== 0;
const dmLagArg = Number(arg('dm-lag', 60));
const DM_LAG = Math.max(0, Math.min(300, Number.isFinite(dmLagArg) ? dmLagArg : 60));
const dmMaxArg = Number(arg('dm-max', 20));
const DM_MAX = Math.max(3, Math.min(60, Number.isFinite(dmMaxArg) ? dmMaxArg : 20));
const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** bv（BV 号或 ep 号）→ cid。番剧那条要走 pagelist，视频走 view。拿不到就返回 0，绝不抛。 */
async function biliCidFor(bv) {
  const id = String(bv || '');
  const opt = { headers: { 'user-agent': BILI_UA, referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(8000) };
  try {
    if (/^ep\d+$/.test(id)) {
      // 番剧要查 pgc 的 season：x/player/pagelist 只认 aid/bvid，传 ep_id 会 -400（2026-11-27 实测）
      const epId = Number(id.slice(2));
      const j = await (await fetch(`https://api.bilibili.com/pgc/view/web/season?ep_id=${epId}`, opt)).json();
      const eps = j?.result?.episodes || [];
      const hit = eps.find((e) => Number(e.ep_id) === epId) || eps[0];
      return Number(hit?.cid) || 0;
    }
    if (/^BV[0-9A-Za-z]{10}$/.test(id)) {
      const j = await (await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${id}`, opt)).json();
      return Number(j?.data?.cid) || 0;
    }
  } catch { /* 网络抖动就当没有弹幕 */ }
  return 0;
}

/** 拉一条片的全部弹幕 → [{t, text}]。接口偶尔 gzip/deflate，解不开再按明文处理。 */
async function fetchDanmaku(cid) {
  const res = await fetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`, {
    headers: { 'user-agent': BILI_UA, referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(15000),
  });
  const raw = Buffer.from(await res.arrayBuffer());
  let xml = raw.toString('utf8');
  if (!xml.includes('<d p=')) {
    for (const fn of [zlib.inflateRawSync, zlib.inflateSync, zlib.gunzipSync]) {
      try { xml = fn(raw).toString('utf8'); break; } catch { /* 换下一种 */ }
    }
  }
  if (!xml.includes('<d p=')) return [];
  const decode = (s) => String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const items = [];
  for (const m of xml.matchAll(/<d p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g)) {
    const parts = String(m[1]).split(',');
    const t = Number(parts[0]);
    const mode = Number(parts[1]);
    if (!Number.isFinite(t)) continue;
    if (mode === 7 || mode === 8) continue;      // 高级/代码弹幕：读不懂还占地方
    const text = decode(m[2]);
    if (text) items.push({ t, text });
  }
  return items;
}

// 刷屏/无信息类：整条就是这些，直接扔。宁可漏掉一句，也别把「哈哈哈哈哈哈」占掉一格。
const DM_JUNK = /^(签到|打卡|许愿|来了|前排|沙发|第一|沙发|前排|占座|冒泡|路过|awsl|yyds|爷青回|\d+|6+|哈+|啊+|草+|牛+|赞+|好+|顶+|好耶|妙啊|前排围观)[!！。.~～]*$/i;

/** 过滤 + 抽样：按时间均匀，每条限长，同文只留一条。返回 [{t,text}]。 */
function pickDanmaku(list, from, to, max) {
  const seen = new Set();
  const clean = [];
  for (const x of list) {
    const text = String(x.text || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 40) continue;
    if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(text)) continue;   // 纯符号/纯表情
    if (DM_JUNK.test(text)) continue;
    if (seen.has(text)) continue;                            // 刷屏只留第一条
    seen.add(text);
    clean.push({ t: +Number(x.t).toFixed(1), text });
  }
  if (!clean.length) return [];
  if (clean.length <= max) return clean;
  // 按时间分桶，每桶取一条 —— 不然「整段取 20 条」会全挤在开头几十秒
  clean.sort((a, b) => a.t - b.t);
  const span = Math.max(1, to - from);
  const buckets = Array.from({ length: max }, () => []);
  for (const x of clean) {
    const k = Math.min(max - 1, Math.max(0, Math.floor(((x.t - from) / span) * max)));
    buckets[k].push(x);
  }
  const out = [];
  for (const b of buckets) if (b.length) out.push(b[Math.floor(b.length / 2)]);
  return out;
}

// ── OCR：字幕条 → 文本（用 RapidOCR，Python 侧批量跑）──────────────────────
// 为什么是 RapidOCR 不是 tesseract：实测 tesseract 的中文模型是印刷体训练的，
// B站 这种设计字体 + 半透明 + 动态背景它读不准（6 帧只对 1~2 帧）；
// RapidOCR（PaddleOCR 的 onnxruntime 轻量版）同几张图逐字正确、置信度 1.0。
//
// 依赖：python -m pip install rapidocr-onnxruntime
// 没装也不致命 —— 会返回空，链路退回"只有画面宫格"。
const OCR_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ocr-subtitles.py');

/**
 * 批量 OCR。输入 [{ t, file }]，返回 [{ t, text, conf }]。
 *
 * 串行跑：RapidOCR 在 CPU 上约 3.5 秒/张。实测开 4 个并发反而更慢（114s vs 93s），
 * 因为每个进程都要加载一次模型、又抢同一批 CPU。所以老实用一个进程。
 * 代价是慢：5 分钟一批大约多花 1.5~3 分钟。所以只对「接口拿不到字幕」的片子跑。
 * 任何失败都返回空数组，绝不抛——没有 OCR 也要能看片。
 */
async function ocrStrips(items) {
  if (!items.length) return [];
  const CHUNKS = 1;
  const size = Math.ceil(items.length / CHUNKS);
  const parts = [];
  for (let i = 0; i < items.length; i += size) parts.push(items.slice(i, i + size));

  const runOne = (chunk) => new Promise((resolve) => {
    let settled = false;
    const done = (rows) => { if (!settled) { settled = true; resolve(rows); } };
    try {
      const child = spawn(PY, [OCR_SCRIPT], {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', () => done([]));
      child.on('exit', (code) => {
        if (code !== 0) {
          log(`OCR 子进程退出 ${code}：${err.trim().slice(0, 200)}`);
          done([]);
          return;
        }
        try { done(JSON.parse(String(out || '[]').trim() || '[]')); }
        catch { done([]); }
      });
      child.stdin.write(JSON.stringify(chunk.map((x) => ({ t: x.t, path: x.file }))));
      child.stdin.end();
      setTimeout(() => { try { child.kill(); } catch {} done([]); }, 180000).unref?.();
    } catch {
      done([]);
    }
  });

  const results = await Promise.all(parts.map(runOne));
  return results.flat();
}

// 每格 640×360：实测够看清画面和字幕，整图 2×2 = 1280×720（token 578/张，比 1920×1080 省 53%）。
// 源视频常常只有 852×480，再往上放大只是白花 token。
// 狂暴模式用 320×180（九格拼出来 960×540）：字节掉四成，同样 2.6MB 能装更长的片子。
const CELL_W = RUSH ? 320 : 640, CELL_H = RUSH ? 180 : 360;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  try {
    fs.appendFileSync(LOG_FILE, `[${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] [frames] ${m}\n`);
  } catch {}
};

class Cdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', (e) => {
      let m = null; try { m = JSON.parse(String(e.data)); } catch { return; }
      const cb = this.pending.get(m.id); if (!cb) return;
      this.pending.delete(m.id); cb(m);
    });
  }
  call(method, params = {}, timeoutMs = 20000) {
    const id = ++this.id;
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(id); resolve(null); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); resolve(m); });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr, timeoutMs = 20000) {
    const m = await this.call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (!m) return { err: 'CDP 无响应' };
    if (m.error) return { err: m.error.message ?? 'CDP 报错' };
    if (m.result?.exceptionDetails) {
      const d = m.result.exceptionDetails;
      return { err: d?.exception?.description ?? d?.text ?? '页内报错' };
    }
    return { value: m.result?.result?.value };
  }
  close() { try { this.ws.close(); } catch {} }
}

// 页面里的扫描器：缩略图打分 → 决定留不留 → 留就画进 3×2 的格子；满一张交回来，node 立刻落盘。
const PAGE_HELPERS = (cols, perGrid, cellW, cellH, subGapMs, cfg) => `(() => {
  if (window.__fishEye && window.__fishEye.ok) return { ok: true, reused: true };
  const BCOLS = ${cols}, BROWS = ${Math.max(1, Math.round(perGrid / cols))}, CW = ${cellW}, CH = ${cellH};
  const FCOLS = ${cfg.fastCols}, FROWS = ${cfg.fastRows};
  const NINE = ${cfg.nine ? 1 : 0};   // 两档 3×3 九格（短边 243，整图 1296×729）
  // 狂暴模式把九格缩到 960×540（每格 320×180）：字节掉四成，同样 2.6MB 能装更长的片子。
  const NINE_CELL_H = ${Number(cfg.nineCellH) || 243};
  const ADAPT = ${cfg.adapt ? 1 : 0}, ADAPT_MED = ${cfg.adaptMedian}, FORCED = ${JSON.stringify(cfg.force || '')};
  const BGMOVE = ${Number(cfg.bgMove) || 2};   // 背景带变化低于它 = 镜头没换，不算换画面
  // B 版（2026-11-27）：强变化豁免 / 结构去重 / 空档上限
  const CUT_SPIKE = ${Number.isFinite(Number(cfg.cutSpike)) ? Number(cfg.cutSpike) : 2.5};
  const HAM_SAME = ${Number.isFinite(Number(cfg.hamSame)) ? Number(cfg.hamSame) : 12};
  const STRONG_GAP = ${Number.isFinite(Number(cfg.strongGapMs)) ? Number(cfg.strongGapMs) : 250};
  const MAX_SKIP = ${Number.isFinite(Number(cfg.maxSkip)) ? Number(cfg.maxSkip) : 2};
  const HARD_MIN = ${Number.isFinite(Number(cfg.hardMinMs)) ? Number(cfg.hardMinMs) : 1000};
  const PICK_BEST = ${cfg.pickBest ? 1 : 0}, BEST_RATIO = ${cfg.bestRatio};
  const FMIN_GAP = ${Number.isFinite(Number(cfg.fastMinGapMs)) ? Number(cfg.fastMinGapMs) : 1000};   // 快剪时的留帧间隔（毫秒）；0 是有效值，不能用 || 吞掉
  // 2026-11-28：快剪由「切镜当场触发 + 保持一段」进，不再等批次中位（见 tick 里 hot）
  const FAST_HOLD = ${Number.isFinite(Number(cfg.fastHoldMs)) ? Number(cfg.fastHoldMs) : 4000};
  const HOT_RATIO = ${Number.isFinite(Number(cfg.hotRatio)) ? Number(cfg.hotRatio) : 2.4};
  const SUB_GAP = ${subGapMs};
  // 2026-11-29（③）：字幕采样自己的节拍与最小间隔（毫秒）。不再跟抓帧节拍走。
  const SUB_POLL = ${Number.isFinite(Number(cfg.subPollMs)) ? Number(cfg.subPollMs) : 300};
  // 2026-11-29（页面内版）：同一段视频至少过这么久才算「新的一跳」。
  // node 驱动的老路子是 0.3 秒（比往返还慢，纯粹防重复打分）；页面内连续跑时放到 0。
  const MIN_DT = ${Number.isFinite(Number(cfg.minDtMs)) ? Number(cfg.minDtMs) : 300} / 1000;
  const SUB_MIN_GAP = ${Number.isFinite(Number(cfg.subMinGapMs)) ? Number(cfg.subMinGapMs) : 500};
  // 一句话至少显示这么久才算"字幕"（火星/闪光是不会停的）。2 倍速下字幕只停 0.75~1 秒，400ms 够用。
  const SUB_STABLE = 400;
  // 2026-11-27（副本·纯记账版）：只加测量，不动判定。
  //   lastKeptLum / lastKeptHash —— 上一张「留住的」帧的向量和结构哈希。判定用的还是 prevLum（上一跳）。
  //   skipRun                    —— 已经连续跳过几跳（空档上限要用的数）。
  //   这几个字段现在只被读去做统计，没有任何一行判定依赖它们。
  const state = {
    ok: true, prevLum: null, prevSub: null, lastT: -99, lastKeepAt: 0, lastStripAt: 0, strips: 0,
    cur: null, pending: null, mode: 'base', recentDiffs: [],
    lastKeptLum: null, lastKeptHash: '', prevHash: '', hasKept: false, skipRun: 0, maxSkipRun: 0,
    lastStrongAt: 0,
    fastUntil: 0,   // 2026-11-28：快剪保持到这个时刻（Date.now() 毫秒）。切镜/大变化当场续期。
  };
  // 结构哈希（dHash 64 位，返回 16 位十六进制串）：
  // 从 32×18 的亮度图上按固定网格取 9×8 个点，比同一行相邻两点的明暗 → 64 个 bit。
  // 为什么不用亮度差判「是不是同一张图」：亮度差对**整体位移/缩放**很敏感、对**结构变化**不敏感，
  // 正好跟我们要的相反。慢推近 = 同一张图放大（该删），水墨打戏 = 结构变了（该留）。
  state.hashOf = (lum) => {
    const xs = [0, 4, 8, 12, 15, 19, 23, 27, 31];
    // 2026-11-28：采样行从 [0,2,5,7,10,12,15,17] 改成只取上半幅。
    // 原来 8 行里 12/15/17 三行落在底部字幕带 —— 37.5% 的结构位被字幕占着，
    // 一句字幕换掉就能把 ham 抬到 20+，于是「同一张脸、只有字幕不同」那几格永远判不出重复
    // （实测 BV1hyWF61EnQ 04:07~04:27 那张：六格几乎一模一样）。
    const ys = [0, 1, 3, 4, 6, 7, 9, 11];
    let h1 = 0, h2 = 0, bit = 0;
    for (let gy = 0; gy < 8; gy += 1) {
      const row = ys[gy] * 32;
      for (let gx = 0; gx < 8; gx += 1) {
        const one = lum[row + xs[gx]] > lum[row + xs[gx + 1]] ? 1 : 0;
        if (bit < 32) h1 = (h1 << 1) | one; else h2 = (h2 << 1) | one;
        bit += 1;
      }
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  };
  state.hamOf = (ha, hb) => {
    if (!ha || !hb || ha.length !== 16 || hb.length !== 16) return null;
    let n = 0;
    for (let i = 0; i < 16; i += 1) {
      const x = parseInt(ha[i], 16) ^ parseInt(hb[i], 16);
      n += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1);
    }
    return n;
  };
  const probe = document.createElement('canvas');
  probe.width = 32; probe.height = 18;
  state.probeCtx = probe.getContext('2d', { willReadFrequently: true });
  // 判断「底部变了没」用的小缩略图（不做识别，只比差异）
  const subProbe = document.createElement('canvas');
  subProbe.width = 64; subProbe.height = 16;
  state.subCtx = subProbe.getContext('2d', { willReadFrequently: true });
  // 裁字幕条：**灰度反色 + 裁到文字那一行**（2026-11-29 实测改的）
  // 原来做的是「亮于 220 的像素变黑、其余变白」的硬二值化，听起来干脆，实际把字的笔画削掉了：
  // 半透明描边 + 抗锯齿的灰边全被抹平，复杂字（應/實/對/處/餘）一读一个错。
  // 六句同一段实测（同一批帧、五种预处理）：
  //   硬二值 220 ：全部带错字，置信度 0.80~0.95
  //   灰度反色+裁紧：六句里四句全对，另两句只错一个字，置信度 0.87~1.00
  //     「但光是應付眼前實力相当的對手」「就費了全力」「我最清楚自己的可怕之处了」都对上了。
  // 所以现在只做反色（保留灰度层次），并按亮像素的外接框把空白边裁掉，再交给 OCR。
  state.pickStrip = (v, t) => {
    const W = v.videoWidth, H = v.videoHeight;
    const sx = Math.round(W * 0.15), sy = Math.round(H * 0.80);
    const sw = Math.max(1, Math.round(W * 0.70)), sh = Math.max(1, Math.round(H * 0.18));
    const scale = sh < 60 ? 3 : 1.5;   // 480p 以下放大 3 倍，1080p 只要 1.5
    const c = document.createElement('canvas');
    c.width = Math.round(sw * scale);
    c.height = Math.round(sh * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const px = img.data;
    const out = ctx.createImageData(c.width, c.height);
    let bright = 0;                       // 亮像素 = 白字本体
    let minX = c.width, maxX = -1, minY = c.height, maxY = -1;
    for (let i = 0, k = 0; i < px.length; i += 4, k += 1) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      const L = r * 0.299 + g * 0.587 + b * 0.114;
      const inv = 255 - L;                // 反色：白字变黑字，灰边保留成灰
      out.data[i] = out.data[i + 1] = out.data[i + 2] = inv;
      out.data[i + 3] = 255;
      // 只有「三通道都亮」才算白字（跟采样那边同一把尺子）：纯白文字 ≈ 255/255/255，
      // 橙红爆闪 R 高 B 低，于是不会被算成字、也不会把外接框撑到整幅。
      if (r > 200 && g > 200 && b > 200) {
        bright += 1;
        const x = k % c.width, y = (k / c.width) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    // 空白条不存：白字通常占 0.4%~45%；比这少=没字（动作/火花），比这多=整屏白/闪白。
    const ratio = bright / Math.max(1, c.width * c.height);
    if (ratio < 0.004 || ratio > 0.45) return null;
    // 2026-11-29：再挡一层「不像字幕」的条。实测 9 张里有 4 张是垃圾（空条、「六」、「Mn」）——
    // 那些是火花/高光，不是字。字幕有两个形状特征：
    //   ① 横着长：一句字幕横跨大半个窗口；火花/高光是个小点。
    //   ② 竖着居中：字幕文字落在这一条的中间地带，不会贴着上下边。
    if (maxX <= minX || maxY <= minY) return null;
    const wideRatio = (maxX - minX) / c.width;
    const midY = ((minY + maxY) / 2) / c.height;
    if (wideRatio < 0.18) return null;
    if (midY < 0.2 || midY > 0.8) return null;
    ctx.putImageData(out, 0, 0);
    // 按外接框裁掉上下左右的大片空白（两侧 15%+15% 的余量本来是白送的），留 8px 边。
    const pad = 8;
    const bx = Math.max(0, minX - pad), by = Math.max(0, minY - pad);
    const bw = Math.min(c.width - bx, (maxX - minX) + pad * 2);
    const bh = Math.min(c.height - by, (maxY - minY) + pad * 2);
    let final = c;
    if (bw > 20 && bh > 20 && (bw < c.width - 2 || bh < c.height - 2)) {
      const t2 = document.createElement('canvas');
      t2.width = bw; t2.height = bh;
      t2.getContext('2d').drawImage(c, bx, by, bw, bh, 0, 0, bw, bh);
      final = t2;
    }
    state.strips += 1;
    return { url: final.toDataURL('image/png'), t: +t.toFixed(1), w: final.width, h: final.height };
  };

  // ── 字幕独立采样（2026-11-29，选的 ③）──────────────────────────────
  // 原来字幕是**跟抓帧节拍一起看**的：慢档 2.5 秒才看一眼、抓完还要停 1.5 秒。
  // 1x 时一句字幕停 2~3 秒，勉强够；2x 只剩 1~1.5 秒，几乎必然整句漏掉。
  // 实测（4K 原片 60 秒）：26 张条里 9 张有字，最后只采信 2 句。
  // 现在：页面里自己按 SUB_POLL 毫秒看一次底部，变化就裁条排队；tick 只把队交回 node。
  // 另外把**检测窗口和裁切窗口对齐**（都是 0.80~0.98）——原来检测看 0.70~0.96、
  // 裁切裁 0.80~0.98，动作画面一动检测就以为字幕变了，抓回来一堆空白条白烧 OCR。
  state.subQueue = [];
  state.drainSubStrips = () => {
    if (!state.subQueue.length) return [];
    const out = state.subQueue.slice(0, 12);   // 一次最多交 12 张，别把一条消息撑爆
    state.subQueue = state.subQueue.slice(out.length);
    return out;
  };
  if (SUB_GAP > 0) {
    state.subTimer = setInterval(() => {
      try {
        if (!state.ok) { clearInterval(state.subTimer); return; }
        const v = document.querySelector('video');
        if (!v || !v.videoWidth || v.paused || v.ended) return;
        const t = +v.currentTime.toFixed(1);
        const sy = Math.round(v.videoHeight * 0.80);
        const sh = Math.max(1, Math.round(v.videoHeight * 0.18));
        const sc = state.subCtx;
        // 2026-11-29①（选的那个）：**关掉平滑**再缩。
        // 原来这一缩是把整块平均下去：3 像素粗的白字笔画被邻着一起平均成灰，
        // 于是「字在不在」要看背景脸不脸黑——字幕压在电光/火焰上时，那一格时亮时暗，
        // 指纹一直抖，永远熬不到"稳定"，整句就漏了（实测「施展地獄業火的魔法」就是这么丢的）。
        // 关掉平滑 = 缩小时直接取源像素（最近邻），白字再细也不会被抹成灰。
        sc.imageSmoothingEnabled = false;
        sc.drawImage(v, 0, sy, v.videoWidth, sh, 0, 0, 64, 16);
        const sd = sc.getImageData(0, 0, 64, 16).data;
        const sn = 64 * 16;
        // 只认「字幕的样子」：白字是亮的。太少的亮像素=没字，太多=整屏白/闪白。
        let bright = 0;
        const mask = new Uint8Array(sn);
        // 2026-11-29①：**「白字」比「亮」窄一层** —— 要求三个通道都亮（无色的白），
        // 不是平均亮度高就行。实测漏掉的那句「施展地獄業火的魔法」压在爆闪上：
        // 整条画面是橙红的亮，按"亮"算亮像素占到七成 → 被判成"闪白"整段跳过；
        // 但文字是纯白（R≈G≈B≈255），火光是有色的（R 高、B 低），这一条就能分开。
        for (let i = 0, k = 0; i < sd.length; i += 4, k += 1) {
          const r = sd[i], g = sd[i + 1], b = sd[i + 2];
          if (r > 200 && g > 200 && b > 200) { bright += 1; mask[k] = 1; }
        }
        const ratio = bright / sn;
        const looksLikeText = ratio >= 0.004 && ratio <= 0.45;
        const wall = Date.now();
        // ── 稳定判据（2026-11-29 改）─────────────────────────────────────────
        // 原来拿「整块掩码的指纹」判稳定，背景一亮指纹就变 → 压在动背景上的字幕永远等不到稳定。
        // 现在拆成两件事：
        //   稳定 = **亮像素的个数**差不多（±15%）持续 400 毫秒 —— 一句字幕停住时这个数很稳，
        //          火星/碎屑划过时它一直在跳，所以能分开。
        //   新鲜 = 跟**上次存下的那张**掩码比，差异 >=6% 才算新出现的一句
        //          （个数差不多但字换了，靠这一条认出来）。
        if (!looksLikeText) {
          state.candMask = null;
        } else {
          // 稳定 = 掩码**结构上**没怎么变（85% 的格子一致），而不是"亮像素个数不变"。
          // 换了个判法：爆闪里白核在动，个数跳得厉害（51.5 那句就卡死在这一步），
          // 但字幕本身这几百毫秒里是钉住的 —— 比较结构更贴这个事实。
          const cand = state.candMask;
          let same = 0;
          if (cand) { for (let k = 0; k < sn; k += 1) if (cand[k] === mask[k]) same += 1; }
          if (!cand || same / sn < 0.85) {
            state.candMask = mask.slice();
            state.candAt = wall;
          } else if ((wall - (state.candAt || 0)) >= SUB_STABLE) {
            let diff = 0;
            const last = state.lastMask;
            for (let k = 0; k < sn; k += 1) if (last && last[k] !== mask[k]) diff += 1;
            const novel = !last || diff / sn >= 0.03;
            if (novel && (wall - state.lastStripAt) >= SUB_MIN_GAP) {
              state.lastStripAt = wall;
              const strip = state.pickStrip(v, t);
              if (strip) {
                // 只有**真存下来**才记成「这句处理过了」。原来先记后存，
                // 被节流或裁切判空的那一句会被永久跳过（实测 6 次变化只出 2 句）。
                state.lastMask = mask.slice();
                state.subChanges = (state.subChanges || 0) + 1;
                state.subQueue.push(strip);
                if (state.subQueue.length > 40) state.subQueue.shift();   // 堆太多就丢最旧的（node 没来得及取）
              }
            }
          }
        }
      } catch { /* 页面里抛错也不能把定时器弄死 */ }
    }, SUB_POLL);
  }

  // 音量：接管 video 的音频输出，读实时频谱。跨域没被静音（实测 2026-11-23），
  // 但万一被静音（ctx 挂起/报错），就退回不分析音量，画面照抓。
  state.audio = null;
  state.audioError = '';
  state.initAudio = () => {
    try {
      if (state.audio) return true;
      const v = document.querySelector('video');
      if (!v) return false;
      // 同一个 <video> 只能建一次 MediaElementSource（再建会抛 already connected），
      // 所以先认页面里已经有的那套，别自己再建一个。
      const shared = window.__fishEyeAudio;
      if (shared && shared.analyser && (!shared.video || shared.video === v)) {
        state.audio = { ctx: shared.ctx, analyser: shared.analyser, buf: new Uint8Array(shared.analyser.frequencyBinCount), baseline: 0 };
        return true;
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) { state.audioError = 'no-audiocontext'; return false; }
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(v);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.4;
      src.connect(analyser);
      analyser.connect(ctx.destination);
      window.__fishEyeAudio = { ctx, analyser, src, video: v };
      state.audio = { ctx, analyser, buf: new Uint8Array(analyser.frequencyBinCount), baseline: 0 };
      return true;
    } catch (e) {
      state.audioError = String((e && e.message) || e);
      return false;
    }
  };
  state.loudness = (h) => {
    if (!state.audio) return null;
    const { ctx, analyser, buf } = state.audio;
    try { if (ctx.state === 'suspended') ctx.resume(); } catch (e) {}
    analyser.getByteFrequencyData(buf);
    let sum = 0;
    for (let k = 0; k < buf.length; k++) sum += buf[k];
    const mean = sum / buf.length;
    const third = Math.floor(buf.length / 3);
    let low = 0;
    for (let k = 0; k < third; k++) low += buf[k];
    low /= third;
    const a = state.audio;
    a.baseline = a.baseline > 0 ? a.baseline * 0.9 + mean * 0.1 : mean;
    const spike = a.baseline > 1 ? mean / a.baseline : 1;
    return { mean: +mean.toFixed(1), low: +low.toFixed(1), base: +a.baseline.toFixed(1), spike: +spike.toFixed(2), hit: spike >= h };
  };
  // 档位：快剪 → 3×2 六宫格；其余 → 2×2。判据只用现成的变化量，按「批次开头」定，一批之内不换。
  state.chooseMode = () => {
    if (FORCED === 'fast' || FORCED === 'slow') return FORCED;
    if (!ADAPT) return 'base';
    // 2026-11-28：切镜/大变化触发的快剪优先于中位判据（保持期内不来回翻档）
    if (state.fastUntil > Date.now()) return 'fast';
    const a = state.recentDiffs.slice(-6).slice().sort((x, y) => x - y);
    if (a.length < 2) return 'base';
    const med = a[Math.floor(a.length / 2)];
    // 迟滞：进六格要 >= 阈值，退回四格要掉到 7 成以下 —— 免得在一条片里来回翻。
    if (state.mode === 'fast') return med >= ADAPT_MED * 0.7 ? 'fast' : 'base';
    return med >= ADAPT_MED ? 'fast' : 'base';
  };
  // 2026-11-27（副本）：强制档（--adapt-force，只有测试会用）要在**第一跳**就生效。
  // 原来 state.mode 初值是 'base'、只在 commit 里更新，而 pick-best 打开时第一次 commit
  // 是空操作（pending 还没建），于是强制 fast 要等到第二次落帧才生效 —— 头一跳仍按慢档的
  // min-gap 判，夹具就不稳（实测同一段两次跑出 13 帧 / 10 帧，真转场一次留一次没留）。
  state.mode = state.chooseMode();
  // 格子大小跟着源比例走（2026-11-25）：原来写死 640×360，竖屏 1080×1920 塞进去就被横着拉扁。
  // 现在短边固定 360、长边按源比例算：16:9 → 640×360，9:16 → 360×640；长边超 720 再整体缩。
  state.pickCell = (shortSide) => {
    const ss = shortSide || 360;
    const v = document.querySelector('video');
    const vw = (v && v.videoWidth) || 16, vh = (v && v.videoHeight) || 9;
    let cw, ch;
    if (vw >= vh) { ch = ss; cw = Math.round(ss * vw / vh); }
    else { cw = ss; ch = Math.round(ss * vh / vw); }
    const lng = Math.max(cw, ch);
    if (lng > 720) { const k = 720 / lng; cw = Math.round(cw * k); ch = Math.round(ch * k); }
    return [Math.max(160, cw), Math.max(160, ch)];
  };
  state.reset = (m) => {
    if (m) state.mode = (m === 'fast' ? 'fast' : 'base');
    // 九格（NINE=1，默认）两档都 3×3：慢档一张 9 帧 × 3 秒 ≈ 27 秒，一轮能覆盖更久。
    const isFast = state.mode === 'fast';
    const nc = NINE ? 3 : (isFast ? FCOLS : BCOLS);
    const nr = NINE ? 3 : (isFast ? FROWS : BROWS);
    // 九格卡在 1296 长边，正好在模型约 1300 的缩放线下面
    const dim = state.pickCell(NINE ? NINE_CELL_H : 360);
    const g = document.createElement('canvas');
    g.width = dim[0] * nc;
    g.height = dim[1] * nr;
    const c = g.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, g.width, g.height);
    state.cur = { canvas: g, ctx: c, n: 0, times: [], parts: [], per: nc * nr, cols: nc, rows: nr, cw: dim[0], ch: dim[1] };
  };
  // 待定（pick-best）：先画到一张单格 canvas，窗口内可被更强的替换；窗口到了才贴进格子。
  state.beginPending = (v, t, diff) => {
    // 尺寸跟着当前格子走：换档时 pending 和 cur 尺寸不一致会被拉伸
    const dim = state.cur ? [state.cur.cw, state.cur.ch] : state.pickCell();
    const c = document.createElement('canvas');
    c.width = dim[0]; c.height = dim[1];
    c.getContext('2d').drawImage(v, 0, 0, v.videoWidth, v.videoHeight, 0, 0, dim[0], dim[1]);
    state.pending = { canvas: c, t: t, diff: diff, swapped: 0 };
  };
  state.swapPending = (v, t, diff) => {
    if (!state.pending) return false;
    const pc = state.pending.canvas;
    pc.getContext('2d').drawImage(v, 0, 0, v.videoWidth, v.videoHeight, 0, 0, pc.width, pc.height);
    state.pending.t = t;
    state.pending.diff = diff;
    state.pending.swapped += 1;
    return true;
  };
  // 秒数标签：同一秒的第二格带十分之一位（播放器缓冲追帧时两帧会落在同一秒）。
  // 抽成纯函数，半张重排也要按「原来那一帧的时间」重烧一遍。
  state.labelFor = (t, prevT) => {
    const mm = String(Math.floor(t / 60)).padStart(2, '0');
    const ss = String(Math.floor(t % 60)).padStart(2, '0');
    const label = mm + ':' + ss;
    if (prevT != null && Math.floor(prevT) === Math.floor(t)) return label + '.' + Math.floor((t % 1) * 10);
    return label;
  };
  // 画标签。字号跟着格子大小走：竖屏格子窄，26px 会盖掉半张画面。
  state.drawLabel = (ctx, x, y, cw, ch, label, idx) => {
    const fz = Math.max(14, Math.round(Math.min(cw, ch) / 14));
    ctx.font = 'bold ' + fz + 'px "Microsoft YaHei", sans-serif';
    const tw = ctx.measureText(label).width;
    const padX = Math.round(fz * 0.35), padY = Math.round(fz * 0.3);
    const barH = Math.round(fz * 1.5);
    ctx.fillStyle = 'rgba(0,0,0,0.62)';
    ctx.fillRect(x + padX, y + padY, tw + fz * 0.8, barH);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, x + padX + Math.round(fz * 0.35), y + padY + Math.round(fz * 1.1));
    // 序号：红底，跟时间标签分开。九格只靠秒数分不清先后，得有个 1~9 兜着。
    if (idx) {
      const bx = x + padX + tw + fz * 0.8 + Math.round(fz * 0.25);
      const bw = Math.max(barH, Math.round(fz * 1.2) + (String(idx).length - 1) * Math.round(fz * 0.62));
      ctx.fillStyle = 'rgba(200,42,42,0.92)';
      ctx.fillRect(bx, y + padY, bw, barH);
      ctx.fillStyle = '#fff';
      ctx.fillText(String(idx), bx + Math.round(fz * 0.3), y + padY + Math.round(fz * 1.1));
    }
  };
  // 把待定的那一帧真正贴进格子；满一张就把图交回去，并按最新变化量给下一张定档。
  state.commit = () => {
    const p = state.pending;
    if (!p) return null;
    state.pending = null;
    if (!state.cur) state.reset(state.chooseMode());
    if (state.cur.n >= state.cur.per) state.reset(state.chooseMode());
    const cur = state.cur;
    const i2 = cur.n;
    const x = (i2 % cur.cols) * cur.cw, y = Math.floor(i2 / cur.cols) * cur.ch;
    cur.ctx.drawImage(p.canvas, x, y, cur.cw, cur.ch);
    // 格子和格子之间画 1px 双色界线（外框不画）：白线压暗底、黑线压亮底，两种画面都分得清。
    if (i2 % cur.cols !== 0) {
      cur.ctx.fillStyle = 'rgba(0,0,0,0.55)';
      cur.ctx.fillRect(x, y, 1, cur.ch);
      cur.ctx.fillStyle = 'rgba(255,255,255,0.45)';
      cur.ctx.fillRect(x + 1, y, 1, cur.ch);
    }
    if (i2 >= cur.cols) {
      cur.ctx.fillStyle = 'rgba(0,0,0,0.55)';
      cur.ctx.fillRect(x, y, cur.cw, 1);
      cur.ctx.fillStyle = 'rgba(255,255,255,0.45)';
      cur.ctx.fillRect(x, y + 1, cur.cw, 1);
    }
    // 秒数标签（同一秒第二格带十分之一位）+ 红底序号
    const prevT = cur.times.length ? cur.times[cur.times.length - 1] : null;
    state.drawLabel(cur.ctx, x, y, cur.cw, cur.ch, state.labelFor(p.t, prevT), i2 + 1);
    cur.n += 1;
    cur.times.push(p.t);
    cur.parts.push(p.canvas);
    const info = { t: p.t, diff: p.diff, swapped: p.swapped, mode: state.mode };
    if (cur.n >= cur.per) {
      info.grid = cur.canvas.toDataURL('image/jpeg', 0.85);
      info.times = cur.times.slice();
      info.cols = cur.cols;
      info.rows = cur.rows;
      info.cw = cur.cw;
      info.ch = cur.ch;
      state.reset(state.chooseMode());
    }
    return info;
  };
  // 第一张也走自适应：canvas 先不建，等第一次落帧（约 3 秒、已有 4~5 跳数据）再按档位建。
  state.cur = null;
  state.info = () => {
    const v = document.querySelector('video');
    // 番剧没有 BV 号，用 ep 号当集号（帧目录就叫 ep431777），这样进度和观剧笔记能对上集。
    const m = location.href.match(/\\/video\\/(BV[0-9A-Za-z]{10})/)
      || location.href.match(/\\/bangumi\\/play\\/(ep\\d+)/);
    let bv = m ? m[1] : '';
    try {
      const st = window.__INITIAL_STATE__;
      if (!bv && st && st.bvid) bv = String(st.bvid);
      if (!bv && st && st.aid) bv = 'av' + st.aid;
    } catch (e) {}
    return {
      bv, hasVideo: !!v,
      t: v ? +v.currentTime.toFixed(1) : 0,
      d: v ? Math.round(v.duration || 0) : 0,
      paused: v ? v.paused : true,
      ended: v ? v.ended : false,
      title: String(document.title || '').slice(0, 80),
    };
  };
  // 返回很小一个对象；只有拼满一张时带 url
  state.tick = (threshold, forceGapMs, loudSpike, minGapMs) => {
    const v = document.querySelector('video');
    if (!v || !v.videoWidth) return { error: 'no-video' };
    const t = +v.currentTime.toFixed(1);
    if (Math.abs(t - state.lastT) < MIN_DT) {
      return { t, skipped: true, paused: v.paused, ended: v.ended };
    }
    state.lastT = t;

    // ① 打分
    const pc = state.probeCtx;
    pc.drawImage(v, 0, 0, 32, 18);
    const d = pc.getImageData(0, 0, 32, 18).data;
    const n = 32 * 18;
    const lum = new Float32Array(n);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) lum[j] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    let diff = 0;
    let diffAll = 0;   // 整幅的原始变化量（含底部字幕带），只记账、不参与判定
    // 背景带（2026-11-26 提的）：只算画面外围一圈（上下两行 + 左右两列）。
    // 静对话时人物在中间动、背景几乎不动 → 全图平均被大片静止背景拉低，
    // 于是「同一张脸拍了 7 遍」也能过阈值；外围这一圈不受影响，
    // 换镜头/打戏时它才会跟着变。用来分辨「镜头内人物在动」和「真的换了画面」。
    let diffBg = 0;
    if (state.prevLum) {
      for (let k = 0; k < n; k++) diff += Math.abs(lum[k] - state.prevLum[k]);
      diff /= n;
      let bgSum = 0, bgN = 0;
      for (let gy = 0; gy < 18; gy += 1) {
        const edgeRow = (gy === 0 || gy === 17);
        for (let gx = 0; gx < 32; gx += 1) {
          if (!edgeRow && gx !== 0 && gx !== 31) continue;
          const k = gy * 32 + gx;
          bgSum += Math.abs(lum[k] - state.prevLum[k]);
          bgN += 1;
        }
      }
      diffBg = bgN ? bgSum / bgN : 0;
    }
    // ── 字幕带（2026-11-28 诊断用：**只量，不参与判定**）────────────────────
    // 发现「烧在画面里的字幕好像会影响快剪判断」。这里把它单独量出来：
    //   dTop = 上半幅（18 行里的 0~11 行）的平均变化
    //   dSub = 底部字幕带（12~17 行）的平均变化
    //   bgTop = 背景带，但**刨掉底部那一条**（字幕换句时它整条在变，会把「背景动了」骗出来）
    // 先只记数；等对着片子看清字幕到底贡献了多少，再决定要不要把它从判据里剔掉。
    let dTop = 0, dSub = 0, bgTop = 0;
    if (state.prevLum) {
      const SUB_ROW = 12;          // 18 行里从第 12 行往下 ≈ 底部 1/3，B站烧的字幕基本都在这
      let tSum = 0, tN = 0, sSum = 0, sN = 0, rSum = 0, rN = 0;
      for (let gy = 0; gy < 18; gy += 1) {
        const inSub = gy >= SUB_ROW;
        for (let gx = 0; gx < 32; gx += 1) {
          const k = gy * 32 + gx;
          const dd = Math.abs(lum[k] - state.prevLum[k]);
          if (inSub) { sSum += dd; sN += 1; } else { tSum += dd; tN += 1; }
          // 背景带（不含字幕带）：顶边整行 + 左右两列（gy 在字幕带之上）
          const onRing = !inSub && (gy === 0 || gx === 0 || gx === 31);
          if (onRing) { rSum += dd; rN += 1; }
        }
      }
      dTop = tN ? tSum / tN : 0;
      dSub = sN ? sSum / sN : 0;
      bgTop = rN ? rSum / rN : 0;
      // 2026-11-28：判据换成**只看上半幅**。
      // 理由（实测 BV1hyWF61EnQ，同一段跑两遍）：
      //   237s 那跳 d=18.0 差一点过阈值，可上半幅只动了 13.0、背景带只动 1.3 ——
      //   全幅那 18 里有 28 的变化来自底部字幕换句。字幕一换就「画面变了」，节奏被字幕带着走。
      // 所以 diff / 背景带都改用不含字幕带的那一半；整幅的原始值留在 diffAll 里，只记账。
      diffAll = diff;
      diff = dTop;
      diffBg = bgTop;
    }
    // ── 阴影测量（2026-11-27，副本版：只记账，不参与判定）──────────────────
    // conc：变化的**空间集中度** = 变化最大的 8 格均值 ÷ 全图均值。
    //   水墨打戏（机位锁死、人在中间打）：背景格差 ≈0、人物格差 40 → conc 十几
    //   慢推近 / 暗部噪点（整幅均匀微变）：所有格差 3~4 → conc ≈ 1
    //   它是「分布」的测量，不是「幅度」的测量，跨片比阈值稳 —— 幅度天生随亮度漂。
    // ham：与上一张「留住的」帧的汉明距离（64 位结构哈希）。0 = 同一张图的另一种尺寸，
    //   30+ = 结构换了。慢推近 ham 小、水墨打戏 ham 大。
    let conc = 0;
    let hamKept = null;
    let hamPrev = null;
    const hash = state.hashOf(lum);
    if (state.prevLum) {
      const cell = new Float32Array(n);
      for (let k = 0; k < n; k += 1) cell[k] = Math.abs(lum[k] - state.prevLum[k]);
      const top = Array.prototype.slice.call(cell).sort((a, b) => b - a).slice(0, 8);
      const topMean = top.reduce((s, x) => s + x, 0) / top.length;
      conc = diff > 0.01 ? Math.round((topMean / diff) * 100) / 100 : 0;
    }
    hamKept = state.hasKept ? state.hamOf(state.lastKeptHash, hash) : null;
    hamPrev = state.hamOf(state.prevHash, hash);
    state.prevHash = hash;
    const first = !state.prevLum;
    state.prevLum = lum;
    if (!first) { state.recentDiffs.push(diff); if (state.recentDiffs.length > 12) state.recentDiffs.shift(); }

    // ①b 字幕条：**不再跟抓帧节拍走**（2026-11-29，③）。
    // 字幕在页面里自己按 SUB_POLL 毫秒采样、变了就裁条排队（见 state.subTimer），
    // 这里只把排到的条交回 node —— node 每跳来取，取多少算多少，跟画面留不留无关。
    const now = Date.now();
    const subStrips = state.drainSubStrips ? state.drainSubStrips() : [];

    // 纯色转场（白屏/黑屏/闪白）：标准差太小，画面里没有信息，别占格子
    let mL = 0;
    for (let k = 0; k < n; k++) mL += lum[k];
    mL /= n;
    let vSum = 0;
    for (let k = 0; k < n; k++) { const dv = lum[k] - mL; vSum += dv * dv; }
    const flat = Math.sqrt(vSum / n) < 3;

    // ② 听响：音量比最近的基线高一大截 = 爆炸/怒吼/BGM 突然变燃/突然开始说话
    const loud = state.loudness(loudSpike);
    const loudHit = !!(loud && loud.hit);

    // ③ 决定留不留
    //   - 单帧变化够大、而且背景也跟着变 = 换镜头/动作，留
    //   - 或者刚响了一下 = 事件点，留
    //   - 否则按时间兜底；但画面几乎完全没动时，兜底时间拉长 3 倍，别把同一片树叶拍六遍
    //
    // 2026-11-26（定）：加一道「背景门槛」（BGMOVE）。
    // 静对话里人物在动、背景纹丝不动，全图平均会被大片静止背景拉低，于是同一张脸能
    // 拍七遍（实测：5 秒里 7 格是同一个芙莉莲）。现在要求背景带也变了才算换画面——
    // 换镜头时背景必然跟着变，所以不挡真变化，只挡「镜头没动、人在动」。
    // 这样阈值就能放心调低给快剪用，静对话那边由背景门槛拦着。
    const nearlyStill = diff < 0.3;
    // 2026-11-30 修（看游戏视频时，一张图里 8 格几乎一模一样）：
    // 那批是 32.7→330.1 秒留 19 帧，其中 02:02 / 03:03 / 04:04 / 05:04 四格同一个画面 ——
    // 播放器在缓冲里「时钟在走、画面没换」，结构哈希跟上一格差不到 HAM_SAME，
    // 兜底却还是每 60 秒照留一张，同一张画面把格子填满。
    // 现在：兜底这张如果结构上跟上一格几乎一样（samePic），要等 5 倍时间才再留一张（60s → 300s）。
    // 正常剧情/打戏走不到这里（那边是 strong / cut 分支），所以不受影响。
    const samePicNow = state.hasKept && hamKept != null && hamKept < 18;
    const forceAfter = forceGapMs * (nearlyStill ? 3 : 1) * (samePicNow ? 5 : 1);
    const forced = (now - state.lastKeepAt) >= forceAfter;
    const bgMoved = first || diffBg >= BGMOVE;   // 背景动了 = 真的换了画面
    // 音量只记录、不抓帧：一声爆炸不该多塞一张图，看片的人会被莫名叫醒
    // ── B 版①：闸口不再各自一票否决 ────────────────────────────────────────
    // 只有两个闸有硬权力：预算（node 侧，只能否决）、空档上限（只能强制留）。
    // 其余三个只提供证据：strong（变化多大）、bgMoved（镜头换没换）、samePic（像不像）。
    // 局部基线：最近 8 跳的变化量中位（**不含这一跳** —— recentDiffs 已经把当前值压进去了）
    const prevDiffs = state.recentDiffs.slice(0, -1);
    const baseMed = (() => {
      const v = prevDiffs.slice().sort((a, b) => a - b);
      return v.length ? v[Math.floor(v.length / 2)] : 0;
    })();
    const spike = baseMed > 0.01 ? diff / baseMed : 99;
    const strong = diff >= threshold && prevDiffs.length >= 4 && spike >= CUT_SPIKE;  // 切镜：相对局部基线突跳
    // ── 快剪：切镜当场触发、保持一小段（2026-11-28，）────────────────
    // 原话：「镜头快速旋转拉扯那段明明该触发快剪，却只留了三张」。
    // 实测（BV1hyWF61EnQ 03:44）：那一跳 d=206（阈值 19），当时却还在慢档 ——
    // 2.5 秒才看一眼，四秒的旋转只捞到 2 张。原因不是判据不灵，是**档位只在拼满一张时重判**，
    // 而重判看的是最近 6 跳的中位：一次切镜根本吹不动中位数（那次要等到 95 秒后才抬起来）。
    // 现在：切镜（strong）或明显大变化（>= 阈值 × HOT_RATIO）当场把快剪续上一段，
    // 过后自动退回慢档；安静段一秒都不多发。
    const hot = strong || diff >= threshold * HOT_RATIO;
    if (hot) state.fastUntil = now + FAST_HOLD;
    // 档位每跳重判：以前只在拼满一张时判，档位永远慢半拍（node 的扫描节拍也跟着慢半拍）
    state.mode = state.chooseMode();
    const tooSoon = state.lastKeepAt > 0 && (now - state.lastKeepAt) < (state.mode === 'fast' ? FMIN_GAP : minGapMs);    const samePic = samePicNow; // 和上一张留住的几乎一样（上面算过，兜底间隔也用它）
    const strongCooling = state.lastStrongAt > 0 && (now - state.lastStrongAt) < STRONG_GAP;

    let keep = false;
    let why = '';
    if (first) { keep = true; why = 'first'; }
    else if (flat) { keep = false; why = 'flat'; }
    // 2026-11-29（定的 ①）：**结构上就是同一张图时，连「切镜必留」也不放行**。
    // 实测 4K 原片 01:15 与 01:15.4 那两格：闪白把变化量顶到爆表判成 strong，
    // 可画面几乎没变 —— 结果同一张脸连拍两张，最扎眼的就是这种。
    // 只有兜底例外：画面真冻住二十秒，总得留一格（forced）。
    else if (samePic && !forced) { keep = false; why = 'same'; }
    // 强变化**绕过最小间隔**：切镜是真的，离上一帧多近都得放（ 2026-11-27）。
    else if (strong && !strongCooling) { keep = true; why = 'strong'; }
    else if (forced) { keep = true; why = 'force'; }
    // 结构上就是同一张图 —— 时间闸换成内容闸，这一步以前由 min-gap 顶着
    else if (samePic) { keep = false; why = 'same'; }
    // 背景没动、又不是强变化 = 同一镜头里的小动静（旧的背景闸，现在只在这个位置生效）
    else if (!bgMoved) { keep = false; why = 'bg'; }
    else if (tooSoon) { keep = false; why = 'tooSoon'; }
    else if (diff >= threshold) { keep = true; why = 'cut'; }
    else { keep = false; why = 'low'; }
    // ── B 版②：空档上限（唯一「必须留」的闸）──────────────────────────────
    // 「删两张放一张」，但有两个前提：
    //   ① **不能是同一张图**（真同一张再放就是重复格，那正是背景闸当初要解决的问题）；
    //   ② 2026-11-28 补：**画面得真的动过**（背景带动了，或者变化本身就过阈值）。
    //      原来只看跳数，于是在快剪档里（0.4 秒一跳）会硬塞格子：实测芙莉莲 5:00 那段，
    //      322.8s 和 324.1s 两格是拿 skipcap 硬塞进去的，背景带只动了 0.01 —— 全片最像「凑数」的就是这种。
    //      快剪档本身扫描就密，空档再长也有兜底间隔（forceGap）接着，不需要它来填。
    if (!keep && !flat && !samePic && state.skipRun >= MAX_SKIP
        && (bgMoved || diff >= threshold)
        && (!state.lastKeepAt || (now - state.lastKeepAt) >= Math.max(HARD_MIN, state.mode === 'fast' ? FMIN_GAP : minGapMs))) {
      keep = true; why = 'skipcap';
    }

    // ③b 窗口内挑最强：这一跳被 min-gap 拦下，但它比待定的那张强得多 → 换掉待定的内容。
    //     不算"留帧"（不另占格子、不动 lastKeepAt），只是让这一格放得更值。
    let swappedNow = 0;
    if (!keep && PICK_BEST && state.pending && !flat && diff >= threshold && diff > state.pending.diff * BEST_RATIO) {
      if (state.swapPending(v, t, diff)) swappedNow = state.pending.swapped;
    }

    // why 已经在上面判定时算好了：first / strong / force / cut / skipcap 是「留」，
    // flat / same / bg / tooSoon / low 是「没留」。分类不清就没法判断是谁在删图。
    const gapSec = state.lastKeepAt ? Math.round(((now - state.lastKeepAt) / 1000) * 10) / 10 : null;
    if (!keep) {
      state.skipRun += 1;
      if (state.skipRun > state.maxSkipRun) state.maxSkipRun = state.skipRun;
      return { t, diff: +diff.toFixed(2), diffBg: +diffBg.toFixed(2), dAll: +diffAll.toFixed(2), dTop: +dTop.toFixed(2), dSub: +dSub.toFixed(2), bgTop: +bgTop.toFixed(2), mode: state.mode, br: +mL.toFixed(1), conc, ham: hamKept, hamPrev, kept: false, why, strong, samePic, skipRun: state.skipRun, gapSec, flat, subStrips, subChanges: state.subChanges || 0, spike: loud ? loud.spike : 0, swapped: swappedNow, paused: v.paused, ended: v.ended };
    }
    state.lastKeepAt = now;
    state.skipRun = 0;
    if (why === 'strong') state.lastStrongAt = now;
    // 参照物换成「这一张」。pick-best 之后如果这一格被更强的帧换掉，参照会差一帧 ——
    // 这是纯记账版的已知误差（测量用，不参与判定），B 版正式做的时候要在 swapPending 里一起更新。
    state.lastKeptLum = lum;
    state.lastKeptHash = hash;
    state.hasKept = true;

    const out = { t, diff: +diff.toFixed(2), diffBg: +diffBg.toFixed(2), dAll: +diffAll.toFixed(2), dTop: +dTop.toFixed(2), dSub: +dSub.toFixed(2), bgTop: +bgTop.toFixed(2), mode: state.mode, br: +mL.toFixed(1), conc, ham: hamKept, hamPrev, kept: true, why, strong, samePic, gapSec, skipRun: 0, flat, cut: diff >= threshold, forced, loudHit, subStrips, subChanges: state.subChanges || 0, spike: loud ? loud.spike : 0, swapped: swappedNow, paused: v.paused, ended: v.ended };

    if (!PICK_BEST) {
      // 老行为：这一帧直接进格子（先过一遍待定，代码路径只有一条，别养两份逻辑）
      state.beginPending(v, t, first ? 0 : diff);
      const c2 = state.commit();
      if (c2) {
        out.committed = { t: c2.t, mode: c2.mode, swapped: 0 };
        if (c2.grid) { out.grid = c2.grid; out.times6 = c2.times; out.cols = c2.cols; out.rows = c2.rows; out.cw = c2.cw; out.ch = c2.ch; }
      }
      return out;
    }

    // ③c 窗口到了：上一张待定先落进格子，这一帧变成新的待定（min-gap 秒后再决）
    const committed = state.commit();
    if (committed) {
      out.committed = { t: committed.t, mode: committed.mode, swapped: committed.swapped };
      if (committed.grid) { out.grid = committed.grid; out.times6 = committed.times; out.cols = committed.cols; out.rows = committed.rows; out.cw = committed.cw; out.ch = committed.ch; }
    }
    state.beginPending(v, t, first ? 0 : diff);
    return out;
  };
  // 收尾：先把还在待定的那张交出去，再把没满的这张半成品交回（一帧都不丢）。
  // 半成品要裁掉没用到的那几行——六格片收尾只剩 2 帧时，留着 1920×1080 的黑底既白花 token 又难看。
  // 图角角标：本批拼了几格（比如 2/9）。只在没拼满时印——压在右下角、离边 2px、
  // 小字号半透明底。半张图的右下角本来就是空的（没填满的格位是画布黑底），
  // 压在那儿正好不挡画面，也不跟每格左上角的时间/序号抢位置。
  state.stampCount = (src, w, h, n, per) => {
    const t2 = document.createElement('canvas');
    t2.width = w; t2.height = h;
    const c2 = t2.getContext('2d');
    c2.drawImage(src, 0, 0, w, h);
    const fz = Math.max(12, Math.round(Math.min(w, h) / 40));
    const txt = n + '/' + per;
    c2.font = 'bold ' + fz + 'px "Microsoft YaHei", sans-serif';
    const tw = c2.measureText(txt).width;
    const padX = Math.round(fz * 0.28), padY = Math.round(fz * 0.2);
    const bw = Math.round(tw + padX * 2), bh = Math.round(fz + padY * 2);
    const x = Math.max(0, w - bw - 2), y = Math.max(0, h - bh - 2);
    c2.fillStyle = 'rgba(0,0,0,0.5)';
    c2.fillRect(x, y, bw, bh);
    c2.fillStyle = 'rgba(255,255,255,0.9)';
    c2.fillText(txt, x + padX, y + bh - padY - Math.round(fz * 0.1));
    return t2.toDataURL('image/jpeg', 0.85);
  };

  state.tail = () => {
    const committed = state.commit();
    if (committed && committed.grid) {
      return { url: committed.grid, times: committed.times, cols: committed.cols, rows: committed.rows, cw: committed.cw, ch: committed.ch, partial: true };
    }
    const cur = state.cur;
    if (!cur || cur.n <= 0) return null;
    // 半张 ≤4 帧、又是多列时，按行裁会变成 3×1 一条细缝；同尺寸重排成 2×2，每格大一倍。
    if (cur.cols > 2 && cur.n <= 4 && cur.parts.length === cur.n) {
      const rc = 2, rr = Math.ceil(cur.n / rc);
      const g2 = document.createElement('canvas');
      g2.width = cur.cw * rc;
      g2.height = cur.ch * rr;
      const c2 = g2.getContext('2d');
      c2.fillStyle = '#000'; c2.fillRect(0, 0, g2.width, g2.height);
      for (let i = 0; i < cur.n; i += 1) {
        const px = (i % rc) * cur.cw, py = Math.floor(i / rc) * cur.ch;
        c2.drawImage(cur.parts[i], px, py, cur.cw, cur.ch);
        state.drawLabel(c2, px, py, cur.cw, cur.ch, state.labelFor(cur.times[i], i ? cur.times[i - 1] : null), i + 1);
      }
      const rp = {
        url: state.stampCount(g2, g2.width, g2.height, cur.n, cur.per), times: cur.times.slice(),
        cols: rc, rows: rr, cw: cur.cw, ch: cur.ch, partial: true, repacked: true,
      };
      state.reset(state.chooseMode());
      return rp;
    }
    const usedRows = Math.max(1, Math.ceil(cur.n / cur.cols));
    const w = cur.cols * cur.cw, h = usedRows * cur.ch;
    let url;
    if (usedRows < cur.rows) {
      const t2 = document.createElement('canvas');
      t2.width = w; t2.height = h;
      t2.getContext('2d').drawImage(cur.canvas, 0, 0, w, h, 0, 0, w, h);
      url = state.stampCount(t2, w, h, cur.n, cur.per);
    } else {
      url = state.stampCount(cur.canvas, w, h, cur.n, cur.per);
    }
    const r = { url, times: cur.times.slice(), cols: cur.cols, rows: usedRows, cw: cur.cw, ch: cur.ch, partial: true };
    state.reset(state.chooseMode());
    return r;
  };

  // ── 跨批接力（2026-11-26 定：递送原则）────────────────────────────
  // 一批看不满一张，别把半张当成品送去就完事：把已经抓到的帧交出来存盘，
  // 下一批抓到的新帧填进这些空格里，填满 9 格才出完整图。
  // 中断了、隔一阵子回来还看同一集，都能接着往上填（换片或往回跳才作废）。
  //
  // dump：把当前攒着的每帧单独编码交出去（存盘用）。parts 里可能是 canvas，
  // 也可能是上次 preload 画回来的 canvas——统一走 toDataURL，尺寸都是 cw×ch。
  state.dump = () => {
    const cur = state.cur;
    if (!cur || cur.n <= 0) return null;
    return {
      times: cur.times.slice(),
      parts: cur.parts.map((cv) => cv.toDataURL('image/jpeg', 0.85)),
      cols: cur.cols, rows: cur.rows, cw: cur.cw, ch: cur.ch, per: cur.per,
      mode: state.mode,
      lastT: cur.times.length ? cur.times[cur.times.length - 1] : 0,
    };
  };

  // preload：把上次攒的帧画回格子，返回接上了几帧。
  // 行列和格子尺寸照上次那张来（不按这次档位重算，否则竖版/横版会错位）。
  state.preload = async (saved) => {
    if (!saved || !Array.isArray(saved.parts) || !saved.parts.length) return 0;
    const nc = Math.max(1, Math.min(4, Number(saved.cols) || 3));
    const nr = Math.max(1, Math.min(4, Number(saved.rows) || 3));
    const cw0 = Math.max(120, Number(saved.cw) || 432);
    const ch0 = Math.max(120, Number(saved.ch) || 243);
    const g = document.createElement('canvas');
    g.width = cw0 * nc; g.height = ch0 * nr;
    const c = g.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, g.width, g.height);
    state.cur = { canvas: g, ctx: c, n: 0, times: [], parts: [], per: nc * nr, cols: nc, rows: nr, cw: cw0, ch: ch0 };
    state.mode = saved.mode === 'fast' ? 'fast' : 'base';
    const cuts = saved.parts.slice(0, nc * nr);
    const imgs = await Promise.all(cuts.map((u) => new Promise((res) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => res(null);
      im.src = u;
    })));
    for (let i = 0; i < imgs.length; i += 1) {
      const im = imgs[i];
      if (!im) continue;
      const cur = state.cur;
      const x = (i % cur.cols) * cur.cw, y = Math.floor(i / cur.cols) * cur.ch;
      // 存成小 canvas 再进 parts，这样 dump 时 toDataURL 对两种来源都成立
      const mini = document.createElement('canvas');
      mini.width = cur.cw; mini.height = cur.ch;
      mini.getContext('2d').drawImage(im, 0, 0, im.width, im.height, 0, 0, cur.cw, cur.ch);
      cur.ctx.drawImage(mini, x, y, cur.cw, cur.ch);
      if (i % cur.cols !== 0) {
        cur.ctx.fillStyle = 'rgba(0,0,0,0.55)'; cur.ctx.fillRect(x, y, 1, cur.ch);
        cur.ctx.fillStyle = 'rgba(255,255,255,0.45)'; cur.ctx.fillRect(x + 1, y, 1, cur.ch);
      }
      if (i >= cur.cols) {
        cur.ctx.fillStyle = 'rgba(0,0,0,0.55)'; cur.ctx.fillRect(x, y, cur.cw, 1);
        cur.ctx.fillStyle = 'rgba(255,255,255,0.45)'; cur.ctx.fillRect(x, y + 1, cur.cw, 1);
      }
      const prevT = cur.times.length ? cur.times[cur.times.length - 1] : null;
      const t2 = Number((saved.times && saved.times[i]) || 0);
      state.drawLabel(cur.ctx, x, y, cur.cw, cur.ch, state.labelFor(t2, prevT), i + 1);
      cur.n += 1;
      cur.times.push(t2);
      cur.parts.push(mini);
    }
    return state.cur ? state.cur.n : 0;
  };

  // ── 页面内自动节拍（2026-11-29 副本）────────────────────────────────────
  // node 只负责「开跑 / 每秒来收一次 / 收尾」，中间的打分与判定全在这里。
  state.autoLog = [];
  state.autoInfo = { ticks: 0, ms: 0, runs: 0, stopped: 0 };
  state.autoErr = '';
  state.auto = (intervalMs, threshold, forceGapMs, loudSpike, minGapMs) => {
    if (state.autoTimer) return { already: true, intervalMs: state.autoInterval };
    state.autoInterval = intervalMs;
    state.autoTimer = setInterval(() => {
      if (!state.ok) { clearInterval(state.autoTimer); state.autoTimer = 0; state.autoInfo.stopped = Date.now(); return; }
      const t0 = performance.now();
      try {
        const g = state.tick(threshold, forceGapMs, loudSpike, minGapMs);
        if (g) { g.runAt = Date.now(); state.autoLog.push(g); }
      } catch (e) {
        state.autoErr = String((e && e.message) || e);
      }
      state.autoInfo.ms += performance.now() - t0;
      state.autoInfo.runs += 1;
      if (state.autoLog.length > 3000) state.autoLog.splice(0, state.autoLog.length - 3000);
    }, intervalMs);
    return { started: true, intervalMs };
  };
  state.autoStop = () => {
    if (state.autoTimer) { clearInterval(state.autoTimer); state.autoTimer = 0; }
    return { stopped: true };
  };
  // 取一批：把排队的拍平交回 node（node 拿到的是和原来 tick 一模一样的对象）
  state.drain = () => {
    const out = state.autoLog;
    state.autoLog = [];
    const info = { ...state.autoInfo, err: state.autoErr, intervalMs: state.autoInterval || 0, timer: !!state.autoTimer };
    return { items: out, info };
  };
  window.__fishEye = state;
  return { ok: true, reused: false };
})()`;

// 2026-12-10：番剧的片头跳过点（同日实测确认的关键事实）。
// B站 打开番剧会把播放位置拨到 OP 结束点（实测第 18 集是 t=88，OP 区间 0–89）、
// rs=4、画面就绪，然后**暂停**等人点播放。所以起播卡住时把它拨到 OP 之后 + play，
// 比干等或重载快得多（重载会把鉴权和缓冲全重置）。拿不到就返回 0，不影响主流程。
async function fetchOpEnd(bv) {
  const m = /^ep(\d+)$/.exec(String(bv || ''));
  if (!m) return 0;
  try {
    const r = await fetch(`https://api.bilibili.com/pgc/player/web/playurl?ep_id=${m[1]}&qn=32&fnval=1&fourk=0`, {
      headers: {
        Referer: `https://www.bilibili.com/bangumi/play/ep${m[1]}`,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(6000),
    });
    const j = await r.json();
    const op = (j?.result?.clip_info_list || []).find((x) => x && x.clipType === 'CLIP_TYPE_OP');
    const end = Number(op?.end);
    return Number.isFinite(end) && end > 0 ? end : 0;
  } catch { return 0; }
}

async function connect() {
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2000) })
    .then((r) => r.json()).catch(() => null);
  if (!Array.isArray(list)) return null;
  // 2026-11-26：番剧（bangumi/play/ep...）也算播放页。原来只认 /video/，
  // 看《奇巧计程车》这种番剧时找不到标签，脚本 0.1 秒就退出、报「没有可用的播放页」。
  const page = list.find((t) => t.type === 'page' && /bilibili\.com\/(video|bangumi\/play)/.test(String(t.url || '')));
  if (!page?.webSocketDebuggerUrl) return null;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP 连接失败')), { once: true });
    setTimeout(() => rej(new Error('CDP 连接超时')), 5000);
  });
  const c = new Cdp(ws);
  await c.call('Runtime.enable');
  return c;
}

function saveGrid(dir, bv, tag, url, times, partial, gc, gr, cwid, chei, repacked) {
  try {
    // 2026-11-28 文件名里的时间要能直接读。
    // 原来是 `grid-<bv>-<tag>-<epoch毫秒>.jpg`，一眼看不出是几点，想对着时间戳检查得逐个换算。
    // 现在用本地时间：`grid-<bv>-<tag>-20261128-161234.jpg`。同一秒撞名就加 -1/-2。
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = (ms) => {
      const d = new Date(ms)
      return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    }
    const now = Date.now()
    // 时间放在 tag **前面**：目录按文件名排序时就等于按时间排序（tag 是序号，只在同一秒内分先后）。
    let file = path.join(dir, `grid-${bv}-${stamp(now)}-${tag}.jpg`)
    for (let n = 1; fs.existsSync(file) && n < 100; n += 1) {
      file = path.join(dir, `grid-${bv}-${stamp(now)}-${tag}-${n}.jpg`)
    }
    fs.writeFileSync(file, Buffer.from(String(url).split(',')[1], 'base64'));
    const cc = Math.max(1, Number(gc) || cols), rr = Math.max(1, Number(gr) || rows);
    const cwi = Math.max(1, Number(cwid) || CELL_W), chi = Math.max(1, Number(chei) || CELL_H);
    let bytes = 0;
    try { bytes = fs.statSync(file).size; } catch {}
    return { file, w: cwi * cc, h: chi * rr, cols: cc, rows: rr, cell: [cwi, chi], times, partial: !!partial, bytes, repacked: !!repacked };
  } catch (e) {
    log(`写宫格失败：${e?.message ?? e}`);
    return null;
  }
}

/** 字幕条落盘（PNG，反色二值化过）。抓完统一 OCR，识别后默认删掉。 */
// ── 观看记录：写给她自己翻的（2026-11-30 「看完的视频打个看完了的标签」）──
// 放 surfcore/state 下，因为她的 qq_read_state 只认那个目录。
// 一行一个片；同一个 key（BV 号 / ep 号）只留一行，重看就更新「看到」，
// 她自己打的「手工：…」标签原样保留。
const WATCH_NOTE = process.env.FISH_EYE_WATCH_NOTE || path.join(HOME, 'surfcore', 'state', '观看记录.md');
const WATCH_NOTE_HEAD = [
  '# 观看记录',
  '',
  '> 抓帧脚本每跑完一批自动记一行。同一个片只留一行，「看到」往后更新。',
  '> 行尾带「手工：」的，是她自己打的标签（看完 / 没看完 / 后段掺片 之类）。',
  '',
].join('\n');

function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function recordWatchNote(r) {
  try {
    const key = String(r.bv || 'video');
    const dur = Number(r.duration) || 0;
    const seen = Number(r.to) || 0;
    const pct = dur > 0 ? Math.min(100, Math.round((seen / dur) * 100)) : 0;
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    const status = r.ended ? '播完' : (pct >= 95 ? '看完' : '看到一半');
    let keepManual = '';
    let lines = [];
    try {
      lines = fs.readFileSync(WATCH_NOTE, 'utf8').split('\n').filter((x) => x.startsWith('- '));
    } catch { /* 第一次写 */ }
    const hit = lines.findIndex((x) => x.includes(` · ${key} · `));
    if (hit >= 0) {
      const m = lines[hit].match(/·\s*(手工：.*)$/);
      if (m) keepManual = ` · ${m[1]}`;
      lines.splice(hit, 1);
    }
    const title = String(r.title || '')
      .replace(/_哔哩哔哩_bilibili$/i, '')
      .replace(/\s+/g, ' ')
      .slice(0, 80) || key;
    const body = `看到 ${mmss(seen)}${dur ? ` / ${mmss(dur)}（${pct}%）` : ''} · ${status}`;
    lines.unshift(`- ${stamp} · ${title} · ${key} · ${body}${keepManual}`);
    fs.mkdirSync(path.dirname(WATCH_NOTE), { recursive: true });
    fs.writeFileSync(WATCH_NOTE, `${WATCH_NOTE_HEAD}${lines.slice(0, 400).join('\n')}\n`, 'utf8');
  } catch (e) {
    log(`观看记录没写成：${e?.message ?? e}`);
  }
}

function saveStrip(dir, bv, strip) {
  try {
    const file = path.join(dir, `sub-${bv}-${Math.round(strip.t * 10)}-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(String(strip.url).split(',')[1], 'base64'));
    return { t: strip.t, file };
  } catch (e) {
    log(`写字幕条失败：${e?.message ?? e}`);
    return null;
  }
}

(async () => {
  let startedAt = Date.now();
  const helpers = PAGE_HELPERS(cols, perGrid, CELL_W, CELL_H, SUB_OCR ? subGapMs : 0, PAGE_CFG);
  const result = {
    ok: false, bv: '', from: 0, to: 0, ended: false,
    scanned: 0, kept: 0, frames: 0, grids: [], subtitles: [], strips: 0, note: '',
    swaps: 0, gridSizes: {},
    why: {},          // 2026-11-27：每跳的「为什么留 / 为什么没留」按原因计数
    maxSkipRun: 0,    // 最长连续跳过几跳（空档上限要盯的就是这个数）
    bgSamples: [],   // 探测用：每跳的「全图变化 vs 背景带变化」，看这两条能不能分开快剪和静对话
    subChanges: 0,   // 2026-11-29：页面数出来的「字幕变了几次」，用来跟采信句数对账
  };

  // 调试用：--dm-only 只取弹幕不抓帧（不需要播放窗）。验证过滤/抽样时用。
  if (process.argv.includes('--dm-only')) {
    const bvId = wantBv || String(arg('bv', '') || '');
    const dmF = Number(arg('from', 0)) || 0;
    const dmT = Number(arg('to', 0)) || (dmF + 240);
    const cid = await biliCidFor(bvId);
    const all = cid ? await fetchDanmaku(cid) : [];
    const picked = pickDanmaku(all.filter((x) => x.t >= dmF && x.t <= dmT), dmF, dmT, DM_MAX);
    console.log(JSON.stringify({ ok: !!cid, bv: bvId, cid, total: all.length, window: [dmF, dmT], picked: picked.length, items: picked }));
    return;
  }

  let c = null;
  try { c = await connect(); } catch (e) { result.note = e?.message ?? String(e); }
  if (!c) {
    result.note = result.note || `没有可用的播放页（CDP ${PORT} 上找不到 B 站视频标签）`;
    return emit(result);
  }

  // ── 测试用：--from 先把片子跳到指定秒并放起来，等它真的在动再开始计时 ──────
  // 不设就照旧从当前位置开始。没有它的话，起点会随调用方的等待时间漂移——
  // 实测同一段两次跑出 6 帧 vs 5 帧，那样根本没法当回归基准。
  const FROM = Number(arg('from', NaN));
  if (Number.isFinite(FROM) && FROM >= 0) {
    await c.eval(`(() => { const v = document.querySelector('video'); if (!v) return 'no-video'; v.currentTime = ${FROM}; const p = v.play(); if (p && p.catch) p.catch(() => {}); return 'ok'; })()`, 8000);
    // 2026-11-29：原来只等 currentTime 往前走（t >= FROM + 0.1）就算就绪，但 seek 刚落地时
    // 播放器还没解码出这一段的帧，drawImage 拿到的是**上一张冻住的**——实测冷启动（页面刚
    // 导航过来 / 这段没缓冲过）前 6 秒整段 d=0、br 恒定在 86.7，跑出来的回归基准全废。
    // 现在多等一条：连续两次采样画面真的变了，才算就绪；30 秒还不动就照常开跑并记 note。
    const PROBE = '(() => {'
      + ' const v = document.querySelector("video"); if (!v) return null;'
      + ' if (!window.__fishEyeWait) { const cn = document.createElement("canvas"); cn.width = 16; cn.height = 16;'
      + '   window.__fishEyeWait = { cn, cx: cn.getContext("2d", { willReadFrequently: true }) }; }'
      + ' const { cn, cx } = window.__fishEyeWait;'
      + ' try { cx.drawImage(v, 0, 0, 16, 16); } catch (e) { return null; }'
      + ' const px = cx.getImageData(0, 0, 16, 16).data; let sum = 0, hash = 0;'
      + ' for (let i = 0; i < px.length; i += 4) { const g = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) | 0; sum += g; hash = (hash * 31 + g) | 0; }'
      + ' return { t: +v.currentTime.toFixed(2), paused: v.paused, w: v.videoWidth, mean: +(sum / 256).toFixed(2), hash };'
      + '})()';
    let prevProbe = null;
    let liveHits = 0;
    let waitedMs = 0;
    while (liveHits < 2 && waitedMs < 30000) {
      await sleep(250);
      waitedMs += 250;
      const st = await c.eval(PROBE, 4000);
      const s = st && st.value;
      if (!s || s.paused || !(s.w > 0) || s.t < FROM + 0.1) { prevProbe = null; liveHits = 0; continue; }
      if (prevProbe && (prevProbe.hash !== s.hash || Math.abs(prevProbe.mean - s.mean) > 0.3)) {
        liveHits += 1;
      } else {
        liveHits = 0;
      }
      prevProbe = s;
    }
    if (liveHits < 2) result.note = `等画面真动等了 ${waitedMs / 1000} 秒没等到（冻帧/暂停？），照常开跑`;
    startedAt = Date.now();   // 计时从真正就绪那一下开始，seek 的等待不算进 seconds
  }

  let prep = await c.eval(helpers, 8000);
  if (prep.err) { result.note = `页面准备失败：${prep.err}`; c.close(); return emit(result); }

  const meta = await c.eval('window.__fishEye ? window.__fishEye.info() : { error: "helpers-gone" }', 6000);
  if (meta.err || !meta.value || meta.value.error) {
    result.note = `读页面失败：${meta.err || meta.value?.error || '无返回'}`;
    c.close(); return emit(result);
  }
  const info = meta.value;
  result.bv = info.bv || wantBv || 'video';
  result.from = info.t || 0;
  result.title = info.title || '';   // 给「本子衔接」用：按标题找她的观剧笔记
  // 2026-11-30：总时长要进观看记录（判断「看完」用）。播放器这一秒不一定已经拿到 duration，
  // 拿不到就记 0，后面按「看到第几秒」记，不瞎猜。
  const durM = await c.eval('(() => { const v = document.querySelector("video"); return v ? Math.round(v.duration || 0) : 0; })()', 5000).catch(() => null);
  result.duration = Number(durM?.value) || 0;
  if (!info.hasVideo) { result.note = '页面上没有播放器'; c.close(); return emit(result); }

  await c.eval('window.__fishEye && window.__fishEye.initAudio && window.__fishEye.initAudio()', 8000);
  const audioOk = await c.eval('!!(window.__fishEye && window.__fishEye.audio)', 5000);
  result.audio = !!(audioOk.value);
  const aerr = await c.eval('window.__fishEye && window.__fishEye.audioError || \'\'', 5000);
  result.audioError = String(aerr.value || '');

  const dir = path.join(FRAME_ROOT, result.bv);
  fs.mkdirSync(dir, { recursive: true });
  touchHeartbeat(result.bv);   // 先摸一下，别让守护在开跑前就把视频掐了

  // ── 起播看门（2026-12-07，选 B）────────────────────────────────────
  // B站 番剧偶尔打开后一直停在 0 秒：缓冲卡住，或者页面还在确认会员/登录态。
  // 原来这里直接开扫 → 整段空的（扫0 留0），守护那边把这当成「暂停」，
  // 5 分钟一到就把窗关了——她看到的就是「抓不到 + 浏览器自己关掉」。
  // 现在先等它起播：8 秒不动就 play() 一次；还不懂就重载页面一次；再不行才照常开跑并写明原因。
  // 这一段同时摸心跳，别让看片守护在等待期间把窗收走。
  {
    const PROBE = '(() => { const v = document.querySelector("video"); if (!v) return { none: true };'
      + ' return { t: +v.currentTime.toFixed(2), paused: !!v.paused, rs: v.readyState || 0, dur: +(v.duration || 0).toFixed(1) }; })()';
    const probe = async () => {
      const r = await c.eval(PROBE, 5000).catch(() => null);
      return r && !r.err ? r.value : null;
    };
    // 2026-12-10：原来 play() 的拒绝被 `p.catch(() => {})` 静默吞掉，救不回来时日志和返回里
    // 一个字都没有（12/10 凌晨就是这样：kick 了，日志只写"先试着放一下"，然后照样 0→0s）。
    // 现在把拒绝原因（NotAllowedError / NotSupportedError…）记在页面里，事后读出来写进 note。
    const kick = () => c.eval('(() => { const v = document.querySelector("video"); if (!v) return { r: "no-video" };'
      + ' if (!v.paused) return { r: "playing", t: +v.currentTime.toFixed(2) };'
      + ' const before = +v.currentTime.toFixed(2);'
      + ' try { const p = v.play();'
      + '   if (p && p.then) p.then(() => { window.__fishEyeKick = { r: "ok", before }; })'
      + '     .catch((e) => { window.__fishEyeKick = { r: "reject:" + ((e && (e.name || e.message)) || "unknown"), before }; });'
      + '   else window.__fishEyeKick = { r: "called", before };'
      + ' } catch (e) { window.__fishEyeKick = { r: "throw:" + ((e && (e.name || e.message)) || "unknown"), before }; }'
      + ' return { r: "kicked", before }; })()', 4000).catch(() => null);
    // 把 play 的最终结果读回来（异步 reject，事后才知道）
    const readKick = async () => {
      const k = await c.eval('window.__fishEyeKick || null', 4000).catch(() => null);
      return k && !k.err ? k.value : null;
    };
    // 帮它跳：直接把位置拨到指定秒并接着放（实测在番剧页一次就成）
    const jump = (sec) => c.eval('(() => { const v = document.querySelector("video"); if (!v) return "no-video";'
      + ' const before = +v.currentTime.toFixed(2);'
      + ' try { v.currentTime = ' + sec + '; } catch (e) { return "seek-throw:" + ((e && (e.name || e.message)) || "unknown"); }'
      + ' try { const p = v.play(); if (p && p.catch) p.catch((e) => { window.__fishEyeKick = { r: "reject:" + ((e && (e.name || e.message)) || "unknown"), before: ' + sec + ' }; }); } catch (e) { return "play-throw:" + ((e && (e.name || e.message)) || "unknown"); }'
      + ' return "jumped:" + Math.round(v.currentTime || 0); })()', 6000).catch(() => null);

    const gateStart = Date.now();
    // 2026-12-10：8 秒 → 45 秒。实测番剧页冷启动要几十秒（同一晚的普通视频第一次也要 1 分 20 秒
    // 才起来），8 秒就判死刑太紧。
    const GATE_MS = 45000;
    let st = await probe();
    let kickInfo = null;
    if (st && !st.none && !(st.t > 0.3)) {
      let nudged = false;
      let jumped = false;
      while (Date.now() - gateStart < GATE_MS) {
        await sleep(600);
        touchHeartbeat(result.bv);
        st = await probe();
        if (!st || st.none) continue;
        if (st.t > 0.3) break;
        if (st.paused && !nudged) { nudged = true; await kick(); log('起播看门：片子停在 0s，先试着放一下'); }
        // 15 秒还不动、但流其实已经拿到了（rs>=2 且有 duration）：别干等，主动帮它跳。
        // 番剧页会停在 OP 结束点（2026-12-10 实测第 18 集：t=88、OP 0–89）暂停着，
        // 拨过去 + play 一次就动；无 OP 标记的片拨到第 2 秒。
        if (!jumped && Date.now() - gateStart > 15000 && st.rs >= 2 && st.dur > 0) {
          jumped = true;
          const opEnd = await fetchOpEnd(result.bv);
          const target = opEnd > 0 ? Math.round(opEnd) + 1 : Math.max(1, Math.min(2, Math.floor(st.dur) - 1));
          const jr = await jump(target);
          const jv = jr && !jr.err ? jr.value : 'eval 失败';
          log(`起播看门：15 秒没动（rs=${st.rs} dur=${st.dur}），拨到 ${target}s 再看（OP ${opEnd ? `结束于 ${opEnd}s` : '无标记'}）→ ${jv}`);
        }
      }
      kickInfo = await readKick();
      if (st && !st.none && !(st.t > 0.3)) {
        const waited = Math.round((Date.now() - gateStart) / 1000);
        const why = [`${waited} 秒停在 ${st.t}s`, `readyState=${st.rs}`, `时长=${st.dur}`];
        if (kickInfo?.r) why.push(`play 返回 ${kickInfo.r}`);
        if (st.rs < 2 && !(st.dur > 0)) {
          // duration 也是 0 = 播放地址根本没回来（2026-12-11 实测：12:47 那次连着重载 5 次，
          // 越要越像在刷接口，B站 更容易限流，反而更回不来）。这种情况重载没有意义，直接收。
          result.note = `播放地址没回来（${why.join('，')}）。重载也没用——等 3~5 分钟再开，别连着试。`;
          log(`起播看门：放弃，播放地址没回来（${why.join('，')}），不重载`);
        } else if (st.rs < 2) {
          // 页面已经知道这条片多长、只是解码没起：这时重载一次是有意义的
          log(`起播看门：${waited} 秒还是 0s 且 readyState=${st.rs}（解码没起），重载页面一次`);
          await c.eval('(() => { try { location.reload(); } catch (e) {} return "reloading"; })()', 4000).catch(() => null);
          const t1 = Date.now();
          let rev = null;
          while (Date.now() - t1 < 45000) {
            await sleep(800);
            touchHeartbeat(result.bv);
            st = await probe();
            if (!st || st.none) continue;
            if (st.t > 0.3) { rev = st; break; }
            if (st.paused) await kick();
            if (st.rs >= 2) { rev = st; break; }   // 有画面了就先开扫，后面交给循环跟
          }
          if (!rev) {
            const k2 = await readKick();
            result.note = `视频一直没起播（${why.join('，')}${k2?.r ? `，重载后 play 返回 ${k2.r}` : ''}）`;
            log(`起播看门：放弃（${why.join('，')}）`);
          } else {
            // 重载后页面里的 helpers 没了，重新注入
            const re = await c.eval(helpers, 8000);
            if (re.err) { result.note = `重载后页面准备失败：${re.err}`; c.close(); return emit(result); }
            const m2 = await c.eval('window.__fishEye ? window.__fishEye.info() : { error: "helpers-gone" }', 6000);
            if (m2.err || !m2.value || m2.value.error) {
              result.note = `重载后读页面失败：${m2.err || m2.value?.error || '无返回'}`;
              c.close(); return emit(result);
            }
            result.from = m2.value.t || 0;
            result.bv = m2.value.bv || result.bv;
            log(`起播看门：重载后起来了（${result.from}s）`);
          }
        } else {
          // 流在、画面就绪、就是不播：把原因照实写给她，别只说「没录到」
          result.note = `视频没起播（${why.join('，')}）。播放窗可能不在前台或被挡，也可能页面卡住了——先 qq_open_video 重开一次。`;
          log(`起播看门：放弃（${why.join('，')}）`);
        }
      } else if (st && !st.none) {
        log(`起播看门：接上了（${st.t}s）${kickInfo?.r && kickInfo.r !== 'ok' ? `，play ${kickInfo.r}` : ''}`);
      }
      // 等待不算进「要看的这段时长」，否则她会少拿到画面
      startedAt = Date.now();
    } else if (st && st.none) {
      // 45 秒等下来连 <video> 都没有：页面没加载好，或者渲染进程崩了。
      result.note = '页面上找不到 <video>（播放器没起来或页面崩了）。先 qq_open_video 重开一次这条片。';
      log('起播看门：页面上没有 <video>');
      startedAt = Date.now();
    }
  }

  // ── 接力：把上次没拼满的那几帧填回格子（2026-11-26 递送原则）────────────
  // 同一个 BV 才接得上（换片天然分目录）；这次从比上次攒到的地方更早看起
  // （往回跳 > 5 秒 = 重看了），旧帧就作废，否则时间顺序会反。
  const pendingPath = path.join(dir, 'pending.json');
  try {
    if (fs.existsSync(pendingPath)) {
      const saved = JSON.parse(fs.readFileSync(pendingPath, 'utf8'));
      // 上一批按停后写的精确位置优先；pending.json 的 lastT 只是最后一张图的时间，会差几秒
      let lastT = 0;
      try {
        const lt = path.join(dir, '.lastto');
        if (fs.existsSync(lt)) lastT = Number(String(fs.readFileSync(lt, 'utf8')).trim()) || 0;
      } catch {}
      if (!lastT) lastT = Number(saved.lastT) || 0;
      const nowT = Number(result.from) || 0;
      if (lastT > 0 && nowT + 5 < lastT) {
        fs.unlinkSync(pendingPath);
        log(`接力作废：这次从 ${nowT}s 看起，比上次攒到 ${lastT}s 更早（往回跳了）`);
      } else {
        // 2026-12-10：这里原来试过"批间空档就拨回去补看"，撤掉了。
        // 原因：批 A 若留帧很少、没写 pending.json，读到的 lastT 还是更早那一批的值，
        // 一拨就把画面甩到几十秒前（实测 A 到 56.4s、B 却从 38s 起），观感比漏帧更差。
        // 漏帧在源头治：批次结束一律按停（见文件末尾），批间画面根本不会往前走。
        // 这里只留一条诊断日志：万一按停没生效，翻日志能看见空档多大。
        if (lastT > 0 && nowT > lastT + 3) {
          log(`批间空档：上次记到 ${Math.round(lastT)}s，这次从 ${Math.round(nowT)}s 起，中间 ${Math.round(nowT - lastT)} 秒没人抓（按停没生效？）`);
        }
        const loaded = await c.eval(`window.__fishEye && window.__fishEye.preload ? window.__fishEye.preload(${JSON.stringify(saved)}) : 0`, 25000);
        const n = Number(loaded?.value) || 0;
        if (n > 0) { result.resumed = n; log(`接力上了：上次攒的 ${n} 帧填回格子`); }
        try { fs.unlinkSync(pendingPath); } catch {}
      }
    }
  } catch (e) { log(`接力读取失败：${e?.message ?? e}`); }

  const deadline = startedAt + seconds * 1000;
  const forceGapMs = forceGapSec * 1000;
  const stripFiles = [];
  let fails = 0, skips = 0, pausedSince = 0, lastResumeAt = 0;
  let cuts = 0, forces = 0, maxSpike = 0, swaps = 0, keptBytes = 0, lastMode = 'base', fastTicks = 0;
  const loudTimes = [];

  // 页面内模式：先把节拍器起在页面里，node 只来取货。
  let inbox = [];
  let inboxInfo = null;
  if (INPAGE) {
    const st = await c.eval(`window.__fishEye ? window.__fishEye.auto(${INPAGE_MS}, ${th}, ${forceGapMs}, ${loudSpike}, ${minGapMs}) : { error: "helpers-gone" }`, 8000);
    if (st.err || st.value?.error) {
      result.note = `页面内节拍没起来：${st.err || st.value?.error}`;
      log(`页面内节拍没起来：${st.err || st.value?.error}`);
    } else {
      log(`页面内节拍已起：每 ${INPAGE_MS} 毫秒一跳`);
    }
  }

  while (Date.now() < deadline) {
    touchHeartbeat(result.bv);
    let g;
    if (INPAGE) {
      if (!inbox.length) {
        await sleep(900);
        const d = await c.eval('window.__fishEye ? window.__fishEye.drain() : { error: "helpers-gone" }', 30000);
        if (d.err || d.value?.error) {
          g = { err: d.err || d.value?.error };
        } else {
          inbox = (d.value?.items || []).slice();
          inboxInfo = d.value?.info || null;
          if (inboxInfo && inboxInfo.err) log(`页面内报错：${inboxInfo.err}`);
        }
      }
      if (!g) {
        if (!inbox.length) continue;      // 这一轮没抓到新画面，回去再等
        g = { value: inbox.shift() };
      }
    } else {
      g = await c.eval(`window.__fishEye ? window.__fishEye.tick(${th}, ${forceGapMs}, ${loudSpike}, ${minGapMs}) : { error: "helpers-gone" }`, 12000);
    }

    // 探测：把每跳的「全图变化 / 背景带变化 / 集中度 / 结构距离 / 留没留 / 为什么」记下来。
    // 2026-11-27：上限 80 → 2000。80 连 12 秒 @0.2 秒扫（60 跳）都够呛，全片扫一遍更是必溢出，
    // 一溢出就正好丢掉最想知道的那段尾巴。2000 条大约 250KB JSON，基准文件不差这点体积。
    if (g.value && g.value.diffBg != null && result.bgSamples.length < 2000) {
      result.bgSamples.push({
        t: +Number(g.value.t).toFixed(1), d: g.value.diff, bg: g.value.diffBg, br: g.value.br,
        conc: g.value.conc, ham: g.value.ham, f: !!g.value.flat, k: !!g.value.kept,
        w: g.value.why, sr: g.value.skipRun, gap: g.value.gapSec,
        // 2026-11-28：字幕带诊断（只记数）
        dt: g.value.dTop, ds: g.value.dSub, bt: g.value.bgTop, m: g.value.mode,
      });
    }

    if (g.err || g.value?.error) {
      fails += 1;
      if (fails === 1 || fails === 3) {
        const tail = await c.eval('window.__fishEye && window.__fishEye.tail ? window.__fishEye.tail() : null', 20000);
        if (!tail.err && tail.value?.url) {
          const saved = saveGrid(dir, result.bv, 'tail', tail.value.url, tail.value.times, true, tail.value.cols, tail.value.rows, tail.value.cw, tail.value.ch, tail.value.repacked);
          if (saved) result.grids.push(saved);
        }
        prep = await c.eval(helpers, 8000);
        await c.eval('window.__fishEye && window.__fishEye.initAudio && window.__fishEye.initAudio()', 8000);
      }
      if (fails >= 6) { result.note = `连续 ${fails} 次扫不到画面（${g.err || g.value?.error}）`; break; }
    } else if (g.value.skipped) {
      fails = 0; skips += 1;
      if (g.value.ended) { result.ended = true; break; }
      if (g.value.paused) {
        if (!pausedSince) pausedSince = Date.now();
        else if (Date.now() - pausedSince > 15000) { result.note = '视频暂停了，先把这段交给你'; break; }
        else if (Date.now() - pausedSince > 1500 && Date.now() - lastResumeAt > 3000) {
          // 看片守护/播放器自己会按暂停。先自救几回，别因为被掐一下就把整段丢了；
          // 15 秒还接不上才收工（上面那条）。节流 3 秒，免得和守护互相抢。
          lastResumeAt = Date.now();
          const back = await c.eval(`(() => { const v = document.querySelector('video'); if (!v) return 'no-video'; if (!v.paused) return 'ok'; const p = v.play(); if (p && p.catch) p.catch(() => {}); return 'resumed'; })()`, 6000).catch(() => null);
          if (back && back.value === 'resumed') {
            result.resumes = (result.resumes || 0) + 1;
            pausedSince = 0;
            log(`被暂停了一次，已接上（第 ${result.resumes} 次，片内 ${g.value.t}s）`);
          }
        }
      } else if (skips >= 10) {
        result.note = `画面停在 ${g.value.t}s 没动（可能在缓冲，或者播放器卡住了）`;
        break;
      }
    } else {
      fails = 0; skips = 0; pausedSince = 0;
      result.scanned += 1;
      // 字幕条和画面格是两条线：不管这帧留不留画面，字幕变了都要收
      // （2026-11-29：一次可能交回好几张 —— 字幕自己按 300ms 采样，比抓帧密）
      if (Array.isArray(g.value.subStrips) && g.value.subStrips.length) {
        for (const one of g.value.subStrips) {
          const savedStrip = saveStrip(dir, result.bv, one);
          if (savedStrip) stripFiles.push(savedStrip);
        }
      }
      // 页面那边数着「字幕变了几次」——这是「应该有多少句」的估计，结算时跟采信的句数对账。
      if (typeof g.value.subChanges === 'number' && g.value.subChanges > result.subChanges) {
        result.subChanges = g.value.subChanges;
      }
      if (typeof g.value.spike === 'number' && g.value.spike > maxSpike) maxSpike = g.value.spike;
      result.to = g.value.t;
      // 记账（2026-11-27）：留没留都数一遍，按原因分。查「是谁在删图」就靠这张表。
      if (g.value.why) result.why[g.value.why] = (result.why[g.value.why] || 0) + 1;
      // 2026-11-28：快剪跳数（诊断「快剪到底有没有被触发」就看这个跟 why 里的 strong 对得上对不上）
      if (g.value.mode === 'fast') fastTicks += 1;
      if (typeof g.value.skipRun === 'number' && g.value.skipRun > result.maxSkipRun) result.maxSkipRun = g.value.skipRun;
      if (g.value.committed && g.value.committed.mode) lastMode = g.value.committed.mode;
      if (g.value.swapped) swaps += 1;   // 窗口内换帧不一定伴随"留帧"，得单独数
      if (g.value.kept) {
        if (g.value.loudHit) loudTimes.push(g.value.t);
        result.kept += 1;
        result.frames += 1;
        if (g.value.cut) cuts += 1;
        if (g.value.forced) forces += 1;
      }
      if (g.value.grid) {
        const saved = saveGrid(dir, result.bv, String(result.frames).padStart(3, '0'), g.value.grid, g.value.times6, false, g.value.cols, g.value.rows, g.value.cw, g.value.ch);
        if (saved) {
          result.grids.push(saved);
          keptBytes += saved.bytes || 0;
          const k = `${saved.cols}x${saved.rows}`;
          result.gridSizes[k] = (result.gridSizes[k] || 0) + 1;
        }
        if (maxGrids > 0 && result.grids.length >= maxGrids) break;
        if (keptBytes > MAX_BYTES) {
          result.note = `这批攒到 ${(keptBytes / 1048576).toFixed(1)}MB（${result.grids.length} 张），到体积预算了先交给你`;
          break;
        }
      }
      if (g.value.ended) { result.ended = true; break; }
    }

    if (INPAGE) continue;   // 页面自己踩节拍，node 只在队列空了才去取下一批
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    // 快剪时催一催：0.4 秒一跳（实测拿到 ~0.44 秒），慢片还是按参数文件的 scan。
    // 2026-11-28：档位改成看**这一跳**报回来的 mode，而不是上一次拼满图时的档位 ——
    // 以前刚切到快剪，node 还要等下一张图拼满（慢档下要 20 多秒）才提速，等于快剪白判。
    const tickMode = g.value && g.value.mode ? g.value.mode : lastMode;
    lastMode = tickMode;
    const beat = tickMode === 'fast' ? FAST_SCAN_MS : scanSec * 1000;
    await sleep(Math.min(beat, remain));
  }

  if (INPAGE) {
    await c.eval('window.__fishEye && window.__fishEye.autoStop ? window.__fishEye.autoStop() : 0', 5000);
    if (inboxInfo) {
      result.inpage = {
        intervalMs: inboxInfo.intervalMs,
        runs: inboxInfo.runs,
        cpuMs: Math.round(inboxInfo.ms),
        queuedLeft: inbox.length,
      };
    }
  }

  // ── 批次一结束就按停（2026-12-10，反馈的"批次中间有间隔、会漏画面"）──────
  // 原来按停放在整个脚本最后，可抓帧停后面还有十几到二十秒的 OCR / 字幕 / 弹幕要跑，
  // 那段时间画面照样往下走，等她下一批回来时就漏掉一大段。
  // 实测：A 批到 121.4s，空 30 秒后 B 批从 172.2s 起 —— 多出来的 50 秒正是 OCR 那段时间播的。
  // 所以抓帧一停就按住，后面的活都不需要画面在动。
  if (result.frames > 0 && !result.ended) {
    let held = 'noop';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pr = await c.eval(`(() => { const v = document.querySelector('video'); if (!v) return 'no-video';
        if (v.paused || v.ended) return 'held@' + Math.floor(v.currentTime || 0);
        try { v.pause(); } catch (e) { return 'pause-throw'; }
        return (v.paused ? 'held@' : 'still-playing@') + Math.floor(v.currentTime || 0); })()`, 6000).catch(() => null);
      held = pr && !pr.err ? String(pr.value) : 'eval 失败';
      if (held.startsWith('held') || held === 'no-video') break;
      await sleep(300);
    }
    result.held = held;
    // 记到按停的实际位置：pause 落地比抓帧结束晚一点点（实测 0.2~1.1 秒），
    // 不修的话下一批会把这 1 秒当成"批间空档"报出来，误导排查。
    const heldAt = /^held@(\d+)$/.exec(held);
    if (heldAt) result.to = Math.max(Number(result.to) || 0, Number(heldAt[1]));
    // 落一个精确的「停在哪」：pending.json 的 lastT 只是最后一张图的时间（比 to 早几秒到十几秒），
    // 拿它算批间空档会误报。下一批读这个文件来对照。
    try { fs.writeFileSync(path.join(dir, '.lastto'), String(result.to), 'utf8'); } catch {}
    log(`抓帧结束，按住画面：${held}`);
  }

  // ── 收尾：先把待定那一帧贴进去，再看这一张满没满（递送原则）──────────────
  // 最后抓到的那一帧还在 state.pending 里等窗口定稿，不 commit 就直接 dump 会漏掉它
  // （第一次实测就漏了：抓到 3 帧只存下 2 帧）。所以先 commit 再判断。
  const fin = await c.eval(`(() => {
    const s = window.__fishEye;
    if (!s) return null;
    const c = s.commit();
    if (c && c.grid) return { full: true, grid: c.grid, times: c.times, cols: c.cols, rows: c.rows, cw: c.cw, ch: c.ch };
    return { full: false };
  })()`, 30000);
  const full = fin && !fin.err ? fin.value : null;

  if (full && full.full) {
    // 这一下刚好拼满一张：它本身就是成品，不用留 pending，也别再出半张
    const saved = saveGrid(dir, result.bv, 'tail', full.grid, full.times, false, full.cols, full.rows, full.cw, full.ch, false);
    if (saved) result.grids.push(saved);
  } else {
    // 没满：照旧给半张图（她眼下有东西看），同时把这几帧存着，下一批抓到的往上填
    const dumpTail = await c.eval('window.__fishEye && window.__fishEye.dump ? window.__fishEye.dump() : null', 30000);
    const carry = dumpTail && !dumpTail.err ? dumpTail.value : null;
    const tail = await c.eval('window.__fishEye && window.__fishEye.tail ? window.__fishEye.tail() : null', 20000);
    if (!tail.err && tail.value?.url) {
      const saved = saveGrid(dir, result.bv, 'tail', tail.value.url, tail.value.times, true, tail.value.cols, tail.value.rows, tail.value.cw, tail.value.ch, tail.value.repacked);
      if (saved) result.grids.push(saved);
    }
    if (carry && Array.isArray(carry.parts) && carry.parts.length) {
      try {
        fs.writeFileSync(pendingPath, JSON.stringify(carry), 'utf8');
        result.carry = { n: carry.parts.length, per: Number(carry.per) || 9 };
      } catch (e) { log(`接力存盘失败：${e?.message ?? e}`); }
    }
  }
  await c.eval('try { if (window.__fishEye) window.__fishEye.ok = false } catch (e) {}', 3000);
  c.close();

  // ── 字幕条 → 文本（RapidOCR，一次性批量）────────────────────────────────
  // 只有「接口拿不到字幕」的片子才会走到这儿；能拿到就直接用接口的文本，一分钱不花。
  if (SUB_OCR && stripFiles.length) {
    const ocrStart = Date.now();
    const rows = await ocrStrips(stripFiles.slice().sort((a, b) => a.t - b.t));
    const good = rows
      .map((row) => ({
        t: Number(row?.t) || 0,
        // 首尾的标点是背景噪声（引号、顿号、逗号），清掉再判断有没有字
        text: String(row?.text ?? '').trim().replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+|[^\u4e00-\u9fa5A-Za-z0-9]+$/g, ''),
        conf: Number(row?.conf) || 0,
      }))
      .filter((row) => row.text && row.conf >= subConf && /[\u4e00-\u9fa5A-Za-z0-9]/.test(row.text));
    // 同一句连着出现只留一条：字幕常停 1~2 秒，会被裁好几次。
    // 2026-11-29 改：**不再要求一字不差**。同一句被 OCR 两遍常差一两个错字
    // （实测「官力相当的對手」/「官力相富的對手」会当成两句留下），
    // 现在按「长度接近 + 八成字同位相同」判重复，留置信度高的那条。
    const norm = (s) => String(s).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    const similar = (a, b) => {
      if (!a || !b) return false;
      if (a === b) return true;
      if (Math.abs(a.length - b.length) > 3) return false;
      let same = 0;
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i += 1) if (a[i] === b[i]) same += 1;
      return same / Math.max(a.length, b.length) >= 0.8;
    };
    const dedup = [];
    for (const row of good) {
      const last = dedup[dedup.length - 1];
      if (last && (row.text === last.text || similar(norm(row.text), norm(last.text)))) {
        if (row.conf > last.conf) dedup[dedup.length - 1] = { ...row, t: last.t };   // 留更准的那条，时间沿用第一次
        continue;
      }
      dedup.push(row);
    }
    result.subtitles = dedup;
    // ── 字幕对账（2026-11-29，「偶尔缺一句我也不知道，除非特地去看字幕文件」）──
    // 页面数着「字幕变了几次」，这里拿它跟「真正认出来的句数」对账：
    // 差出来的就是**这一次漏掉的句子**，直接写进 note，她/他不用去翻文件也能看见。
    // 只在差得明显时提示（差 1 句以内算正常抖动：淡入淡出、同一句换行都会被多数一次）。
    result.subChanges = Number(result.subChanges) || 0;
    const missed = Math.max(0, result.subChanges - dedup.length);
    if (SUB_OCR && result.subChanges >= 4 && missed >= 2) {
      const rate = Math.round(((dedup.length / result.subChanges) * 100));
      result.subAudit = { changes: result.subChanges, lines: dedup.length, missed };
      const tip = `字幕对账：这一段抓到 ${result.subChanges} 次「像字幕」的画面，认出来 ${dedup.length} 句（${rate}%）。`
        + `差的 ${missed} 处多半是闪白/火花被当成字幕，也可能真漏了句子——别拿字幕当完整台词，拿不准的地方看画面。`;
      result.note = result.note ? `${result.note}｜${tip}` : tip;
      log(tip);
    }
    result.strips = stripFiles.length;
    result.ocrMs = Date.now() - ocrStart;
    log(`OCR ${stripFiles.length} 条 → 采信 ${dedup.length} 句（${result.ocrMs}ms）`);
    // 识别完把条图删掉：一批几十张，留着占地
    if (Number(arg('keep-strips', 0)) === 0) {
      for (const item of stripFiles) { try { fs.unlinkSync(item.file); } catch {} }
    }
  }

  result.ok = result.frames > 0 && result.grids.length > 0;
  result.cuts = cuts;
  result.forces = forces;
  result.swaps = swaps;
  result.fastTicks = fastTicks;
  result.loud = loudTimes.slice(0, 30);
  result.maxSpike = +maxSpike.toFixed(2);

  // ── 弹幕：这一批跑完顺手拉一次（不烧画面；落后 DM_LAG 秒，防剧透）──────────
  // 放在 note 之前：拿不到就当没有，绝不因为弹幕影响画面。
  if (DM_ON) {
    try {
      const cid = await biliCidFor(result.bv);
      const dmTo = Math.floor(result.to - DM_LAG);
      const dmFrom = Math.max(Math.floor(result.from), dmTo - 240);   // 最多往回看 4 分钟
      if (cid && dmTo - dmFrom >= 20) {
        const all = await fetchDanmaku(cid);
        const picked = pickDanmaku(all.filter((x) => x.t >= dmFrom && x.t <= dmTo), dmFrom, dmTo, DM_MAX);
        result.danmaku = { from: dmFrom, to: dmTo, total: all.length, items: picked };
        log(`弹幕 ${all.length} 条 → 采 ${picked.length} 条（${dmFrom}~${dmTo}s）`);
      } else {
        result.danmaku = { skipped: cid ? `这段太短（${dmTo - dmFrom}s），不取弹幕` : '拿不到 cid（番剧/VIP 可能受限）' };
      }
    } catch (e) {
      result.danmaku = { skipped: `弹幕没取到：${e?.message ?? e}` };
    }
  }

  if (!result.note) {
    const subNote = result.subtitles.length ? `，字幕 ${result.subtitles.length} 句` : '';
    const sizes = Object.entries(result.gridSizes).map(([k, v]) => `${k}×${v}`).join(' ');
    result.note = result.ok
      ? `扫了 ${result.scanned} 次，留 ${result.frames} 个画面（换镜头 ${cuts}、兜底 ${forces}、窗口内换掉 ${swaps}${subNote}），拼成 ${result.grids.length} 张${sizes ? `（宫格 ${sizes}）` : ''}`
      : '一个画面都没留';
  }

  // ── 狂暴模式跑完先把画面按住（2026-11-30，定：只在狂暴里按）──────────
  // 实测 BV1CH4y1576H（芙莉莲 Zoltraak）：两批之间各丢 15 秒，卡在换批的缝里 ——
  // 她看完一批、想几秒、再调下一批的时候视频还在自己往下播。
  // 狂暴的批次短、换批密，缝最致命，所以这里一结束就 pause，下一批开头脚本会自己 v.play() 接上
  // （见上面的 resume 逻辑），播放窗也不会关（守护只在暂停很久之后才关）。
  // **只在狂暴里做**：平时那一档一批 110 秒，人自己也会翻同一个窗口，
  // 每批跑完就按停会打断他看片 —— 那是拿他的体验换十几秒，不值。
  // 2026-12-10：按停已经挪到"抓帧一结束"那里做了（见上面），这里不再重复。
  // 这里只补一次保险：万一上面那次没按住（页面自己抢回播放），收尾时再试一遍。
  if (result.ok && !result.ended && result.held && !String(result.held).startsWith('held')) {
    const pr2 = await c.eval(`(() => { const v = document.querySelector('video'); if (!v) return 'no-video';
      if (v.paused || v.ended) return 'held@' + Math.floor(v.currentTime || 0);
      try { v.pause(); } catch (e) { return 'pause-throw'; }
      return (v.paused ? 'held@' : 'still-playing@') + Math.floor(v.currentTime || 0); })()`, 6000).catch(() => null);
    const h2 = pr2 && !pr2.err ? String(pr2.value) : 'eval 失败';
    if (h2 !== result.held) log(`收尾再按一次：${h2}`);
  }

  // ── 观看记录（2026-11-30 定）──────────────────────────────────────
  // 每批跑完记一行；同一个 BV 只留一行，重看就更新「看到」。她自己用「手工：」补标签。
  recordWatchNote(result);
  log(`${result.bv} ${result.from}→${result.to}s 扫${result.scanned} 留${result.frames} 格${result.grids.length} ${result.ended ? '播完' : '到点'}`);
  if (RUSH) {
    result.rush = true;
    disarmRush(`${result.bv} ${result.from}→${result.to}s，${result.grids.length} 张`);
  }
  emit(result);
})();

function emit(r) {
  if (asJson) { console.log(JSON.stringify(r)); return; }
  console.log(r.note);
  for (const g of r.grids) {
    const ts = (g.times || []).map((t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`).join(' ');
    console.log(`  ${g.file}  ${ts}`);
  }
  if (!r.ok && r.note) process.exitCode = 1;
  const whyLine = Object.entries(r.why || {}).map(([k, v]) => `${k}=${v}`).join(' ');
  if (whyLine) console.log(`  为什么：${whyLine}｜最长空档 ${r.maxSkipRun || 0} 跳`);
}

