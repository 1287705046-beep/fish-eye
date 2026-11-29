// 陪看参数：一个文件，三处读写。
//
//   · 设置页（DSH 插件「陪看」分区）
//   · 播放器左侧那块面板（surfcore 的 bili-player-guard 注入，见 bili-eye-tuning.mjs）
//   · 抓帧脚本启动时的默认值（watch-frames）
//
// 改哪一处都一样 —— 三个地方读写的都是下面这个文件。
// 命令行的显式参数永远优先：脚本先取 tuning，再被 argv 覆盖。
//
// 2026-11-28（狗修金）：面板和设置页的描述重写了一遍，每个数都说清「改大改小会怎样」，
// 并且把 B 版那几个判据（cutSpike / hamSame / maxSkip / hardMin / strongGap / fastHold）
// 也搬进来 —— 以前它们写死在脚本里，面板上调不到，等于设置只覆盖了一半。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 参数文件。想放别处就设 FISH_EYE_TUNING（老名字 FISH_EYE_TUNING_FILE 也认）。 */
export const TUNING_FILE = process.env.FISH_EYE_TUNING
  || process.env.FISH_EYE_TUNING_FILE
  || path.join(os.homedir(), '.dsh', 'see-now', 'watch-tuning.json');

export const TUNING_DEFAULTS = {
  // 节奏
  scan: 0.5, th: 20, bgMove: 2, minGap: 3, fastMinGap: 1, fastScan: 0.2, forceGap: 20, maxGrids: 20,
  // 2026-11-28 加：快剪的「触发-保持」和 B 版判据（以前只写在脚本里，面板调不到）
  fastHold: 4, cutSpike: 2.5, hamSame: 12, strongGap: 0.25, maxSkip: 2, hardMin: 1,
};

/**
 * 每一项允许的范围。滑块和写接口都按这个夹，别让人把自己调进坑里。
 * 单位见 TUNING_LABELS：秒的几个是 0.1 精度，其余按各自步长取整。
 */
export const TUNING_RANGE = {
  scan: [0.2, 3],
  th: [5, 60],
  bgMove: [0, 20],        // 0 = 关掉背景门槛，回到老行为
  minGap: [1, 10],        // 慢档：两张图之间至少隔这么久
  fastMinGap: [0.2, 5],   // 快剪：判定成快剪后改用这个间隔（0.2 秒 = 扫描节拍的极限）
  fastScan: [0.1, 1],     // 快剪时的扫描节拍：密度真上限就是它
  forceGap: [5, 60],
  maxGrids: [6, 20],
  // 2026-11-28 新增
  fastHold: [0.5, 15],    // 切镜触发后，快剪保持多久（秒）
  cutSpike: [1.2, 6],     // 切镜判据：相对最近几跳中位的倍数
  hamSame: [0, 40],       // 「同一张图」的结构位容忍度（0 = 只认完全一致的）
  strongGap: [0, 2],      // 切镜冷却（秒）
  maxSkip: [1, 20],       // 空档上限（连续跳过多少跳就硬留一张）
  hardMin: [0, 10],       // 空档上限硬留时的最小间隔（秒）
};

/** 这几个是"秒"或小数，保留一位；其余（阈值、张数、结构位）取整。 */
const TENTH_KEYS = new Set(['scan', 'minGap', 'fastMinGap', 'fastScan', 'forceGap', 'fastHold', 'cutSpike', 'strongGap', 'hardMin']);

/**
 * 界面上的一句话说明（设置页和播放器面板共用）。
 * 写法：先说这个数管什么，再说调大/调小分别会发生什么 —— 让人不看代码也能判断该动哪根。
 */
export const TUNING_LABELS = {
  scan: '抓取间隔（秒）：慢档多久看一眼画面。调小=看得勤、两秒内的动作不容易漏，但每批覆盖的时间短、token 多；调大=省，中间的动作会被整段跳过。快剪段由「快剪扫描」接管，不看这个。',
  th: '运动捕捉：画面变化到多少才算「换画面了」。数小=灵敏（轻微动作也留，容易连着留近似图）；数大=迟钝（只认明显换镜）。比的是画面**上半幅**，底部字幕不参与。',
  bgMove: '背景门槛：画面外围那一圈要变这么多，才算镜头真动了。静静说话时人物在动、背景不动，不设这道门同一张脸能拍七八格。调高=更严（只认真换镜）；调低=更松（机位锁死时的动作也留）；0=关掉。',
  minGap: '最小间隔（秒）：慢档两张图之间至少隔这么久，免得同一秒连拍好几张。快剪段改用「快剪间隔」。',
  fastMinGap: '快剪间隔（秒）：判定成快剪后改用这个。0.7 约等于每秒留一张；0.2 是扫描节拍的极限（再小也没新画面可扫），token 会翻倍。',
  fastScan: '快剪扫描（秒）：快剪时多久看一眼画面。这才是密度的真上限——留帧间隔填得比它小没用。0.4 秒≈每秒看 2.5 次。',
  forceGap: '兜底间隔（秒）：画面一直不动，最多隔这么久也留一格，免得定格镜头整段消失。',
  maxGrids: '每批张数：一批最多几张图。实际还会被体积闸（约 2.6MB）卡一次，先到哪个算哪个。',
  fastHold: '快剪持续（秒）：一出现切镜或大变化，就临时切到快剪、按「快剪扫描/间隔」抓这么久，然后自动退回慢档。调大=打戏/连切段抓得更全；调小=只保切镜那一两秒。',
  cutSpike: '切镜判据（倍数）：这一跳的变化要比**最近几跳的中位**大这么多倍才算「切镜」，切镜可以无视最小间隔立刻留。调小=更容易判切镜（多留）；调大=只认真正突兀的换镜。',
  hamSame: '「同一张图」容忍度（结构位 0~64）：和上一张留住的帧差这么少就当重复删掉（字幕不算在内）。调小=更敢删（慢推近、同机位会合并）；调大=宁留重复也不删。',
  strongGap: '切镜冷却（秒）：连着切镜时，两次「切镜必留」至少隔这么久，防止无限连拍。',
  maxSkip: '空档上限（跳）：连着跳过这么多跳，下一张硬留一张（结构上完全重复的除外）——就是「删两张放一张」那个数。调小=长镜头不容易整段没；调大=更省。',
  hardMin: '空档上限的最小间隔（秒）：硬留那一下，至少距上次留帧这么久。画面几乎没动时，防止按跳数硬塞重复格进来。',
};

export const TUNING_KEYS = Object.keys(TUNING_DEFAULTS);

/** 夹到合法范围。非数字返回 null，由调用方决定报错还是忽略。 */
export function clampTuning(key, value) {
  const range = TUNING_RANGE[key];
  const number = Number(value);
  if (!range || !Number.isFinite(number)) return null;
  const [min, max] = range;
  // 2026-11-26 修：原来只有 scan 保留一位小数，其余一律 Math.round ——
  // 于是 fastMinGap 填 0.1 会被取整成 0，再被范围夹成下限，"快抓"永远调不出来。
  const rounded = TENTH_KEYS.has(key) ? Math.round(number * 10) / 10 : Math.round(number);
  return Math.max(min, Math.min(max, rounded));
}

/** 读参数文件；坏了、缺了、字段不是数字，都退回默认值，绝不抛。 */
export function readTuning(file = TUNING_FILE) {
  const out = { ...TUNING_DEFAULTS };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of TUNING_KEYS) {
      const value = Number(saved?.[key]);
      // 2026-11-26 修：原来是 `value > 0`，把 0 当无效值丢回默认值 ——
      // 于是 minGap / fastMinGap / bgMove 这几个「0 有意义」的参数在面板上拉到 0，
      // 文件里写进去的是 0，读回来却还是默认值，怎么调都没用。负数仍然要挡。
      if (Number.isFinite(value) && value >= 0) out[key] = value;
    }
  } catch {}
  return out;
}

/** 只写认识的字段，写前先夹。返回落盘的最终值；写失败返回 null。 */
export function writeTuning(patch, file = TUNING_FILE) {
  // 合并写，不整份覆盖：这个文件是「播放器面板」和「设置页」共用的，
  // 两边可能认得的键不一样（老面板只认四个），整份覆盖会把另一边的值抹回默认。
  const next = readTuning(file);
  for (const key of TUNING_KEYS) {
    if (patch?.[key] === undefined) continue;
    const value = clampTuning(key, patch[key]);
    if (value !== null) next[key] = value;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 2026-11-28：把文件里不认识的键原样留着（老版本/别处写的），只覆盖自己认的。
    let raw = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
    } catch {}
    fs.writeFileSync(file, `${JSON.stringify({ ...raw, ...next }, null, 2)}\n`, 'utf8');
    return next;
  } catch {
    return null;
  }
}
