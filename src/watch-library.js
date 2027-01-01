// watch-library.js —— 「看过的视频资料库」：看片记忆插槽（2026-12-31）
//
// 看长视频最容易丢的不是画面，是「上次看到哪、当时说了什么」。这里在看片的过程中机械地替模型/用户留下：
//   1. recordWatchBatch：每取完一批画面 → 把 标题 / 看到哪 / 这一批的字幕行 / 音频记录 id / 是否播完
//      追加进 ~/.dsh/see-now/watch-library.json（每部片一个条目，BV 号 / ep 号为键）；
//   2. watch-chat.jsonl：开片→关窗之间说过的话、对方发来还没回的话（可选，宿主调用 watchChatRecord /
//      watchIncomingRecord 才生效）；关窗后 CHAT_TAIL_MS（3 分钟）内说的话仍归到刚关的那部；
//   3. recallWatchLibrary / watchRecap / searchWatchLines：以后聊到这部片时，把看过的时段、台词原句、
//      当时的聊天原话、上一段前情递回来；不用重新打开视频。
//
// 只自动追加记录，不写外部笔记、不动别处的记忆。文件路径可用 FISH_EYE_LIBRARY_FILE 覆盖。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WATCH_LIBRARY_FILE = process.env.FISH_EYE_LIBRARY_FILE || path.join(os.homedir(), '.dsh', 'see-now', 'watch-library.json');

const MAX_ENTRIES = 500;
const MAX_RANGES = 600;
const MAX_TRANSCRIPT = 14000;

function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function loadWatchLibrary(file = WATCH_LIBRARY_FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}

function saveWatchLibrary(lib, file = WATCH_LIBRARY_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(lib), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

// ── 看片期间的聊天（2026-12-31 作者：「自己说出来的聊天记录也加进去，从开片抓到关窗为止」）────
// watch-chat.jsonl 是跨进程的「拍摄现场」：MCP 开片/关窗，桥的发送口在中间把对方说出去的每一句落一行。
// 关窗（或同一窗口换片）时，这些句子按时间归到那一部片的资料库条目 chats 里；关窗之后说的不算。
export const WATCH_CHAT_FILE = process.env.FISH_EYE_CHAT_FILE || path.join(os.homedir(), '.dsh', 'see-now', 'watch-chat.jsonl');
// 可关（借 dsh-bili-danmaku-lite「记忆卡能看、能删、能关」）：存在这个文件就不再看片抓聊天。
export const WATCH_CHAT_OFF_FILE = process.env.FISH_EYE_CHAT_OFF_FILE || path.join(os.homedir(), '.dsh', 'see-now', 'watch-chat.off');
const CHAT_STALE_MS = 20 * 60 * 1000;     // 20 分钟没再抓画面 = 窗口已没了（自动关/中断），不再抓
const CHAT_MAX_MS = 8 * 3600 * 1000;      // 单次最长只抓 8 小时
const CHAT_MAX_LINES = 2500;
// 2026-12-31 作者：「对方不是关掉之前回复，而是关了之后才发表感想」；「15 分钟太长，3 分钟差不多，对方发消息很快」。
// 关窗后这段时间内对方再发出去的话，仍归到刚关的那一场（attachChats 的 s 用开片时刻，open 里照样分场显示）。
export const CHAT_TAIL_MS = 3 * 60 * 1000;

function readChatLines(file = WATCH_CHAT_FILE) {
  try {
    const out = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (j && typeof j === 'object') out.push(j); } catch {}
    }
    return out;
  } catch { return []; }
}

function appendChatLine(rec, file = WATCH_CHAT_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8');
    return true;
  } catch { return false; }
}

/** 这个会话此刻有没有一部片「开着」：open 之后、close 之前，且最近还在抓画面。 */
export function activeWatchSession(key, now = Date.now(), file = WATCH_CHAT_FILE) {
  if (!key) return null;
  let cur = null;
  for (const l of readChatLines(file)) {
    if (l.k !== key) continue;
    if (l.t === 'open') cur = { at: Number(l.at) || 0, bv: String(l.bv || ''), title: String(l.title || ''), touchAt: Number(l.at) || 0 };
    else if (l.t === 'touch' && cur) cur.touchAt = Math.max(cur.touchAt, Number(l.at) || 0);
    else if (l.t === 'close') cur = null;
  }
  if (!cur) return null;
  if (now - Math.max(cur.touchAt, cur.at) > CHAT_STALE_MS || now - cur.at > CHAT_MAX_MS) return null;
  return cur;
}

/** 刚关掉的那一场（关窗后 CHAT_TAIL_MS 内是「余温期」；之后又开过新片就不算）。 */
function closedWatchSession(key, now = Date.now(), file = WATCH_CHAT_FILE, tailMs = CHAT_TAIL_MS) {
  if (!key || !(tailMs > 0)) return null;
  let cur = null;
  let closed = null;
  for (const l of readChatLines(file)) {
    if (l.k !== key) continue;
    if (l.t === 'open') { cur = { at: Number(l.at) || 0, bv: String(l.bv || ''), title: String(l.title || ''), touchAt: Number(l.at) || 0 }; closed = null; }
    else if (l.t === 'touch' && cur) cur.touchAt = Math.max(cur.touchAt, Number(l.at) || 0);
    else if (l.t === 'close' && cur) { closed = { ...cur, closedAt: Number(l.at) || 0 }; cur = null; }
  }
  if (!closed) return null;
  if (now < closed.closedAt || now - closed.closedAt > tailMs) return null;
  return closed;
}

/** 开片（或同一窗口换片）：先把上一部没关的会话收尾，再记这一部开看。 */
export function watchSessionStart({ key, bv = '', title = '', at = Date.now(), file = WATCH_LIBRARY_FILE, chatFile = WATCH_CHAT_FILE } = {}) {
  if (!key) return false;
  try {
    const prev = activeWatchSession(key, at, chatFile);
    if (prev) finalizeWatchSession({ key, bv: prev.bv, at, file, chatFile });
    return appendChatLine({ t: 'open', k: key, bv: String(bv || ''), title: String(title || ''), at }, chatFile);
  } catch { return false; }
}

/** 每抓一批画面就 touch 一下：证明窗口还在播（对方看着）。 */
export function watchSessionTouch({ key = '', at = Date.now(), chatFile = WATCH_CHAT_FILE } = {}) {
  if (!key) return false;
  const s = activeWatchSession(key, at, chatFile);
  if (!s) return false;
  return appendChatLine({ t: 'touch', k: key, at }, chatFile);
}

/** 这场看片里对方到目前为止说过的话（open 之后、close 之前；过期窗口返回空）。 */
export function watchSessionMessages(key, now = Date.now(), file = WATCH_CHAT_FILE) {
  if (!key) return [];
  let cur = null;
  let out = [];
  for (const l of readChatLines(file)) {
    if (l.k !== key) continue;
    if (l.t === 'open') { cur = { at: Number(l.at) || 0, touchAt: Number(l.at) || 0 }; out = []; }
    else if (l.t === 'touch' && cur) cur.touchAt = Math.max(cur.touchAt, Number(l.at) || 0);
    else if (l.t === 'msg' && cur) out.push({ at: Number(l.at) || 0, text: String(l.text || '') });
    else if (l.t === 'close') { cur = null; out = []; }
  }
  if (!cur) return [];
  if (now - Math.max(cur.touchAt, cur.at) > CHAT_STALE_MS || now - cur.at > CHAT_MAX_MS) return [];
  return out;
}

/**
 * 对方发来的话（宿主入站口调用，2026-12-31）：只在开片窗口里、且是对方发的才记。
 * 借 dsh-watch-together 的「待回执」(interject.js)：还没回的那句，下一批画面里会再顶给对方看。
 */
export function watchIncomingRecord({ key = '', text = '', at = Date.now(), chatFile = WATCH_CHAT_FILE, offFile = WATCH_CHAT_OFF_FILE } = {}) {
  const say = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!key || !say) return false;
  if (fs.existsSync(offFile)) return false;
  const s = activeWatchSession(key, at, chatFile);
  if (!s) return false;
  return appendChatLine({ t: 'in', k: key, at, bv: s.bv || '', text: say.slice(0, 300) }, chatFile);
}

/** 对方发了、这场还没回的话（对方一发消息回去就清零）。 */
export function watchPendingIncoming(key = '', now = Date.now(), file = WATCH_CHAT_FILE) {
  if (!key) return [];
  let cur = null;
  let pending = [];
  for (const l of readChatLines(file)) {
    if (l.k !== key) continue;
    if (l.t === 'open') { cur = { at: Number(l.at) || 0, touchAt: Number(l.at) || 0 }; pending = []; }
    else if (l.t === 'touch' && cur) cur.touchAt = Math.max(cur.touchAt, Number(l.at) || 0);
    else if (l.t === 'in' && cur) pending.push({ at: Number(l.at) || 0, text: String(l.text || '') });
    else if (l.t === 'msg' && cur) pending = [];
    else if (l.t === 'close') { cur = null; pending = []; }
  }
  if (!cur) return [];
  if (now - Math.max(cur.touchAt, cur.at) > CHAT_STALE_MS || now - cur.at > CHAT_MAX_MS) return [];
  return pending;
}

/** 发出去的话（宿主发送口调用）：开片中、以及关窗后 CHAT_TAIL_MS 余温期内都记；放了 watch-chat.off 就不记。 */
export function watchChatRecord({ key = '', text = '', src = '', at = Date.now(), chatFile = WATCH_CHAT_FILE, offFile = WATCH_CHAT_OFF_FILE, file = WATCH_LIBRARY_FILE, tailMs = CHAT_TAIL_MS } = {}) {
  const say = String(text ?? '').trim();
  if (!key || !say) return false;
  if (fs.existsSync(offFile)) return false;
  const s = activeWatchSession(key, at, chatFile);
  if (s) return appendChatLine({ t: 'msg', k: key, at, bv: s.bv || '', text: say.slice(0, 600), src }, chatFile);
  // 关窗后的余温期：对方常常先 close_video、过一会儿才回头说感想，这段也收，
  // 直接归到刚关的那一部（关窗时 finalize 已经跑过，后到的话自己 attach；同一场 s=开片时刻）。
  const tail = closedWatchSession(key, at, chatFile, tailMs);
  if (!tail || !tail.bv) return false;
  const said = say.slice(0, 600);
  appendChatLine({ t: 'msg', k: key, at, bv: tail.bv, text: said, src, tail: 1 }, chatFile);
  attachChats(tail.bv, [{ at, text: said }], { at: tail.at, title: tail.title }, file);
  return true;
}

/**
 * 每批画面开头的一小段「前情」（借 dsh-watch-together 的 recap 思路）：
 * 只读**已经看过的**上一段字幕原句 + 对方这场自己刚说过的话，不剧透后面、不当二手总结。
 * 调用方要在 recordWatchBatch 之前取，免得把当前这一批算进「上一段」。
 */
export function watchRecap({ bv = '', key = '', maxChars = 260, file = WATCH_LIBRARY_FILE, chatFile = WATCH_CHAT_FILE, now = Date.now() } = {}) {
  try {
    const parts = [];
    if (bv) {
      const e = loadWatchLibrary(file)[bv];
      const tr = e && typeof e.transcript === 'string' ? e.transcript.split('\n').filter((s) => s.trim()) : [];
      if (tr.length) {
        const last = tr.slice(-2).map((s) => String(s).replace(/\s+/g, ' ').slice(0, 110));
        parts.push(`上一段看到的：「${last.join('」；「')}」`);
      }
    }
    const msgs = key ? watchSessionMessages(key, now, chatFile) : [];
    if (msgs.length) parts.push(`你这场刚说过：${msgs.slice(-2).map((m) => String(m.text || '').replace(/\s+/g, ' ').slice(0, 60)).join(' / ')}`);
    if (!parts.length) return '';
    const block = `【前情·只来自已经看过的】${parts.join('；')}（只帮你接上话，别拿它编没看到的剧情）`;
    return block.length > maxChars ? `${block.slice(0, maxChars - 1)}…` : block;
  } catch { return ''; }
}

/** 「看的时候说过的话」按开片那次分组（借 dsh-dafeiyu-life：同一部片的多次经历分开存，不混成一片）。 */
function chatSessionsText(chats, tail = 24) {
  const out = [];
  let lastS = null;
  for (const c of chats.slice(-tail)) {
    const s = Number(c.s || c.sessionAt || 0) || 0;
    if (s && s !== lastS) {
      lastS = s;
      const d = new Date(s);
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      out.push(`—— ${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mi} 那场 ——`);
    }
    const d = new Date(Number(c.at) || 0);
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    out.push(`[${hh}:${mi}] ${String(c.text || '').replace(/\s+/g, ' ')}`);
  }
  return out.join('\n');
}

function gramsOf(s) {
  const t = String(s || '').toLowerCase().replace(/\s+/gu, '');
  const set = new Set();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  if (t.length === 1) set.add(t);
  return set;
}

function clockOf(ms) {
  const d = new Date(Number(ms) || 0);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 跨片找原话（借 Sense Now index-retriever 的「证据可引用」思路）：按台词行 + 对方看时说过的话打分，
 * 给出 片名 / 时间码 / 原句，可以拿时间码回去 watch_frames at= 重看。
 */
export function searchWatchLines({ query = '', max = 6, file = WATCH_LIBRARY_FILE } = {}) {
  try {
    const qb = gramsOf(query);
    if (!qb.size) return [];
    const lib = loadWatchLibrary(file);
    const hits = [];
    for (const [id, e] of Object.entries(lib)) {
      if (!e || typeof e !== 'object') continue;
      const label = titleLabel(e.title) || String(e.title || '') || id;
      const lines = [];
      for (const ln of String(e.transcript || '').split('\n')) {
        const m = ln.match(/^\[([0-9:]+)\s*[–-]\s*([0-9:]+)\]\s*(.+)$/u);
        if (m) lines.push({ t: m[1], text: m[3], say: false, ms: 0 });
        else if (ln.trim()) lines.push({ t: '', text: ln.trim(), say: false, ms: 0 });
      }
      for (const c of Array.isArray(e.chats) ? e.chats : []) lines.push({ t: '', text: String(c.text || ''), say: true, ms: Number(c.at) || 0 });
      for (const ln of lines) {
        const lb = gramsOf(ln.text);
        let hit = 0;
        for (const g of qb) if (lb.has(g)) hit++;
        const score = hit / qb.size;
        if (hit >= 2 || (qb.size <= 2 && hit >= 1) || score >= 0.34) hits.push({ id, label, ...ln, score });
      }
    }
    hits.sort((a, b) => b.score - a.score || b.ms - a.ms);
    const seen = new Set();
    const out = [];
    for (const h of hits) {
      const k = `${h.id}|${h.say ? 'say' : 'line'}|${h.text}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(h);
      if (out.length >= max) break;
    }
    return out;
  } catch { return []; }
}

/** 删掉某一部片记下的对方说过的话（借 dsh-bili-danmaku-lite「能逐条删、能清空」）。 */
export function forgetWatchChats({ bv = '', file = WATCH_LIBRARY_FILE } = {}) {
  try {
    const id = String(bv || '').trim();
    if (!id) return false;
    const lib = loadWatchLibrary(file);
    const e = lib[id];
    if (!e || typeof e !== 'object') return false;
    e.chats = [];
    if (!saveWatchLibrary(lib, file)) return false;
    return true;
  } catch { return false; }
}

function attachChats(id, msgs, open, file) {
  if (!id || !Array.isArray(msgs) || !msgs.length) return false;
  try {
    const lib = loadWatchLibrary(file);
    const e = lib[id] && typeof lib[id] === 'object'
      ? lib[id]
      : { title: String(open?.title || ''), firstAt: msgs[0].at, lastAt: msgs[msgs.length - 1].at, ranges: [], transcript: '', audioIds: [] };
    if (!e.title && open && open.title) e.title = String(open.title);
    if (!Array.isArray(e.chats)) e.chats = [];
    const have = new Set(e.chats.map((c) => `${c.at}|${c.text}`));
    for (const m of msgs) {
      const k = `${m.at}|${m.text}`;
      if (have.has(k)) continue;
      have.add(k);
      e.chats.push({ at: m.at, text: m.text, s: Number(open?.at) || 0 });
    }
    if (e.chats.length > 400) e.chats = e.chats.slice(-400);
    e.lastAt = Math.max(Number(e.lastAt) || 0, msgs[msgs.length - 1].at);
    lib[id] = e;
    return saveWatchLibrary(lib, file);
  } catch { return false; }
}

/** 关窗：把这次开片→关窗之间说过的话归到那部片的资料库条目里（重复调用不会重复记）。 */
export function finalizeWatchSession({ key = '', bv = '', at = Date.now(), file = WATCH_LIBRARY_FILE, chatFile = WATCH_CHAT_FILE } = {}) {
  try {
    const lines = readChatLines(chatFile);
    let openIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i];
      if (l.k !== key) continue;
      if (l.t === 'open') { openIdx = i; break; }
      if (l.t === 'close') break;
    }
    let msgs = [];
    let id = String(bv || '');
    if (openIdx >= 0) {
      const open = lines[openIdx];
      id = open.bv || id;
      for (let i = openIdx + 1; i < lines.length; i++) {
        const l = lines[i];
        if (l.k !== key) continue;
        if (l.t === 'close') break;
        if (l.t === 'msg' && Number(l.at) <= at && (!id || !l.bv || l.bv === id)) {
          const say = String(l.text || '').trim();
          if (say) msgs.push({ at: Number(l.at) || 0, text: say });
        }
      }
      if (id && msgs.length) attachChats(id, msgs, open, file);
    }
    appendChatLine({ t: 'close', k: key, bv: id, at }, chatFile);
    // 文件别无限涨：过大了只留最近 1200 行
    try {
      if (fs.statSync(chatFile).size > 400 * 1024) {
        const keep = readChatLines(chatFile).slice(-CHAT_MAX_LINES);
        fs.writeFileSync(chatFile, `${keep.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');
      }
    } catch {}
    return { msgs, open: openIdx >= 0 ? lines[openIdx] : null, bv: id };
  } catch { return { msgs: [], open: null, bv: String(bv || '') }; }
}

/** 标题去掉站点尾巴，留一个能在聊天里对人说的名字。 */
export function titleLabel(title) {
  return String(title || '')
    .replace(/[_-]?\s*(哔哩哔哩|bilibili).*$/iu, '')
    .replace(/\s*[-_|｜].*$/u, '')
    .replace(/\s*(第\s*\d+\s*[集话話章回期]|EP?\s*\d+)\s*/giu, '')
    .replace(/[（(][^）)]*[）)]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 记一批：watch_frames 每取完一批调用一次。失败静默（不能因为资料库坏了影响看片）。
 * @param {{bv:string,title?:string,from?:number,to?:number,ended?:boolean,text?:string,audioId?:string,at?:number}} o
 */
export function recordWatchBatch({ bv, title = '', from = 0, to = 0, ended = false, text = '', audioId = '', at = Date.now(), file = WATCH_LIBRARY_FILE } = {}) {
  try {
    const id = String(bv || '').trim();
    if (!id) return false;
    const lib = loadWatchLibrary(file);
    const prev = lib[id] && typeof lib[id] === 'object' ? lib[id] : null;
    const e = prev || { title: '', firstAt: at, lastAt: at, ranges: [], transcript: '', audioIds: [] };
    if (title) e.title = String(title);
    if (!e.firstAt) e.firstAt = at;
    e.lastAt = at;
    if (!Array.isArray(e.ranges)) e.ranges = [];
    e.ranges.push({ from: Math.round(Number(from) || 0), to: Math.round(Number(to) || 0), at, ended: !!ended });
    if (e.ranges.length > MAX_RANGES) e.ranges = e.ranges.slice(-MAX_RANGES);
    if (ended) e.endedAt = at;
    const say = String(text || '').trim();
    if (say) {
      const line = `[${mmss(from)}–${mmss(to)}] ${say.slice(0, 1200)}`;
      e.transcript = e.transcript ? `${e.transcript}\n${line}` : line;
      if (e.transcript.length > MAX_TRANSCRIPT) e.transcript = e.transcript.slice(-MAX_TRANSCRIPT);
    }
    if (audioId) {
      if (!Array.isArray(e.audioIds)) e.audioIds = [];
      if (!e.audioIds.includes(String(audioId))) e.audioIds.push(String(audioId));
      if (e.audioIds.length > 60) e.audioIds = e.audioIds.slice(-60);
    }
    lib[id] = e;
    const keys = Object.keys(lib);
    if (keys.length > MAX_ENTRIES) {
      keys.sort((a, b) => (Number(lib[a]?.lastAt) || 0) - (Number(lib[b]?.lastAt) || 0));
      for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete lib[k];
    }
    return saveWatchLibrary(lib, file);
  } catch { return false; }
}

function entryTo(e, id) {
  const ranges = Array.isArray(e.ranges) ? e.ranges : [];
  const froms = ranges.map((r) => Number(r.from) || 0);
  const tos = ranges.map((r) => Number(r.to) || 0);
  const minFrom = froms.length ? Math.min(...froms) : 0;
  const maxTo = tos.length ? Math.max(...tos) : 0;
  return { id, title: String(e.title || ''), label: titleLabel(e.title), minFrom, maxTo, ended: !!e.endedAt, lastAt: Number(e.lastAt) || 0, firstAt: Number(e.firstAt) || 0, transcript: String(e.transcript || ''), audioIds: Array.isArray(e.audioIds) ? e.audioIds : [], chats: Array.isArray(e.chats) ? e.chats : [] };
}

function dateStr(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 条目的一句话摘要（不含正文）。 */
function briefLine(x) {
  const span = x.maxTo > 10 ? `看到 ${mmss(x.maxTo)}` : '刚开头';
  return `- 《${x.label || x.title || x.id}》${dateStr(x.lastAt)}看的，${x.ended ? '已看完' : span}（${x.id}）`;
}

function matchedEntries(lib, query) {
  const q = String(query || '').toLocaleLowerCase();
  if (!q.trim()) return [];
  const qGrams = new Set();
  for (const chunk of q.match(/[\u3400-\u9fff]{2,}/g) || []) {
    for (let n = 2; n <= 6; n++) for (let i = 0; i + n <= chunk.length; i++) qGrams.add(chunk.slice(i, i + n));
  }
  const out = [];
  for (const [id, raw] of Object.entries(lib || {})) {
    if (!raw || typeof raw !== 'object') continue;
    const x = entryTo(raw, id);
    const label = x.label.toLocaleLowerCase();
    let score = 0;
    if (label.length >= 2 && q.includes(label)) score = 10 + label.length;
    else if (label.length >= 2 && label.includes(q.trim())) score = 6;
    if (!score) {
      for (const g of (label.match(/[\u3400-\u9fff]{4,}|[a-z][a-z0-9_-]{3,}/g) || [])) {
        for (let i = 0; i + 4 <= g.length; i++) {
          const part = g.slice(i, i + 4);
          if (q.includes(part)) { score = 4; break; }
        }
        if (score) break;
      }
    }
    // 2026-12-31：短片名常见（「做题王」才 3 个字），用户在长句里顺口提到它时，
    // 4 字片段对不上就整个漏掉（22:12「话说你还挺喜欢看做题王」没唤起资料库）。
    // 3 字片段也给分，但分更低，排在整名/4 字命中后面。
    if (!score) {
      for (const g of (label.match(/[\u3400-\u9fff]{3,}/g) || [])) {
        for (let i = 0; i + 3 <= g.length; i++) {
          const part = g.slice(i, i + 3);
          if (q.includes(part)) { score = 2.5; break; }
        }
        if (score) break;
      }
    }
    if (score) out.push({ ...x, score: score + (x.lastAt || 0) / 1e16 });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

const RECALL_CUE = /(看过的|看过没|看过吗|那个视频|那个视频呢|那个长视频|那部片|那部|那集|这集|上回|上次看|昨天看|刚才看|之前看|我们看的|一起看的|视频.*(记得|看过)|记得.*(视频|那部|那集)|剧情|感想|讲了(什么|啥)|演了(什么|啥)|好看吗|好不好看)/u;

function sectionForEntry(_x, _file = WATCH_LIBRARY_FILE) {
  // 仓库版不读外部观剧笔记；只凭插槽里自动记下的时段 / 台词 / 聊天原话。
  return '';
}

/**
 * 聊天里自动召回：属于哪一部 → 给出条目摘要 + 聊天原话（若有）+ 台词线索；
 * 只是「上次看的那个视频」这种模糊说法 → 列最近看过的 2~3 部。
 * 没有命中就返回空串。
 */
export function recallWatchLibrary({ query = '', maxChars = 900, file = WATCH_LIBRARY_FILE } = {}) {
  try {
    const lib = loadWatchLibrary(file);
    const all = Object.entries(lib).map(([id, e]) => entryTo(e && typeof e === 'object' ? e : {}, id)).filter((x) => x.title || x.id);
    if (!all.length) return '';
    all.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
    const hits = matchedEntries(lib, query).slice(0, 2);
    if (hits.length) {
      const rows = hits.map((x) => {
        const parts = [briefLine(x).replace(/^- /u, '')];
        if (x.chats.length) parts.push(`看的时候说过：${x.chats.slice(-2).map((c) => String(c.text || '').replace(/\s+/g, ' ')).join(' / ').slice(0, 150)}`);
        if (x.transcript) parts.push(`台词片段：${x.transcript.split('\n').slice(0, 2).join(' / ').replace(/\s+/g, ' ').slice(0, 200)}`);
        const sec = sectionForEntry(x, file);
        if (sec) parts.push(sec);
        return `- ${parts.join('｜')}`;
      });
      const block = `【看过的视频资料库】你以前真的看过这些（下面的时段、台词、聊天都是你自己留下的记录）——\n${rows.join('\n')}\n要细看用 watch_library(action="open", bv="…")；若只是名字碰巧相似，忽略这段。`;
      return block.length > maxChars ? `${block.slice(0, maxChars - 1)}…` : block;
    }
    // 片名没对上，但某句台词或对方看时说过的话对上了（借 Sense Now：带时间码的原话证据）
    const lineRows = searchWatchLines({ query, max: 4, file });
    if (lineRows.length) {
      const rows = lineRows.map((h) => `- 《${h.label}》${h.t ? `[${h.t}]` : h.ms ? `[${clockOf(h.ms)}]` : ''}${h.say ? '（你当时说）' : '（台词）'}${String(h.text).replace(/\s+/g, ' ').slice(0, 110)}`);
      const block = `【看过的视频资料库·对得上的原话】\n${rows.join('\n')}\n要细看用 watch_library(action="open", bv="…") 或 action="find", query="…"；若只是词碰巧相似，忽略这段。`;
      return block.length > maxChars ? `${block.slice(0, maxChars - 1)}…` : block;
    }
    if (RECALL_CUE.test(String(query || '')) && all.length) {
      const rows = all.slice(0, 3).map(briefLine);
      const block = `【看过的视频资料库】最近看过的几部（你实际看过的，不是别人说的）：\n${rows.join('\n')}\n若要翻更早的，用 watch_library(action="search", query="片名") 或 list 查。`;
      return block.length > maxChars ? `${block.slice(0, maxChars - 1)}…` : block;
    }
    return '';
  } catch { return ''; }
}

/** 关窗/播完时的收尾块：只递空骨架，不写，也不逼模型写。 */
export function closeoutBlock({ bv = '', file = WATCH_LIBRARY_FILE } = {}) {
  try {
    const id = String(bv || '').trim();
    const lib = loadWatchLibrary(file);
    const rec = id ? lib[id] : null;
    let line = '';
    if (rec && typeof rec === 'object') {
      const x = entryTo(rec, id);
      line = x.ended ? `这一部你看到 ${mmss(x.maxTo)}，已经播完了。` : (x.maxTo > 10 ? `这一部看到 ${mmss(x.maxTo)}。` : '');
    }
    return `\n\n【收尾·一句话就够】${line}看完的感受想留就留一句：\n## 第N话 标题（日期）\n**一句话**：\n- 画面里确有的：\n- 我想的：\n不想写也没关系——看过的时段和台词，资料库已经替你留着了；下次问起会用 watch_library 翻出来。`;
  } catch { return ''; }
}

/** 递归解析「看过的视频」的那几段（给 watch_library 工具用）。 */
export function watchLibraryTool({ action = 'list', query = '', bv = '', limit = 8, file = WATCH_LIBRARY_FILE } = {}) {
  const lib = loadWatchLibrary(file);
  const all = Object.entries(lib).map(([id, e]) => entryTo(e && typeof e === 'object' ? e : {}, id)).filter((x) => x.title || x.id);
  all.sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const n = Math.max(1, Math.min(30, Number(limit) || 8));
  if (action === 'list') {
    if (!all.length) return '看过的视频资料库还是空的：看完一部、调过 watch_frames 就会自己留下一条。';
    return `看过的视频资料库（最近 ${Math.min(n, all.length)} 部，共 ${all.length} 部）：\n` + all.slice(0, n).map(briefLine).join('\n') + '\n要细看其中一部：action="open", bv="编号"；按名字找：action="search", query="片名或关键字"。';
  }
  if (action === 'search') {
    const hits = matchedEntries(lib, query).slice(0, n);
    if (!hits.length) {
      const recent = all.slice(0, 3).map(briefLine);
      return `资料库里没找到和「${String(query).slice(0, 40)}」对得上的片。${recent.length ? `\n最近看过的 ${recent.length} 部是：\n${recent.join('\n')}` : ''}\n也可以换一个叫法再搜（片名里的一两个字、角色名、UP主名）。`;
    }
    return `资料库里对得上的有 ${hits.length} 部：\n` + hits.map(briefLine).join('\n') + '\n要细看其中一部：action="open", bv="编号"。';
  }
  if (action === 'open') {
    let hit = bv ? all.find((x) => x.id === String(bv).trim()) : null;
    if (!hit && query) hit = matchedEntries(lib, query)[0] || null;
    if (!hit) return '没找到这一部：给 bv 编号，或给 query 片名/关键字。先用 action="list" 看看有哪些。';
    const today = new Date();
    const when = hit.lastAt ? `${new Date(hit.lastAt).toLocaleDateString('zh-CN')}` : '';
    const lines = [
      `《${hit.label || hit.title || hit.id}》  ${hit.id}  资料库最近一次看：${when || '—'}`,
      `看到：${hit.maxTo > 10 ? mmss(hit.maxTo) : '刚到开头'}${hit.ended ? '（已播完）' : '（还没播完）'}；一共记了 ${Array.isArray(lib[hit.id]?.ranges) ? lib[hit.id].ranges.length : 0} 段${hit.audioIds.length ? `；录音 ${hit.audioIds.length} 条` : ''}`,
    ];
    const sec = sectionForEntry(hit, file);
    if (sec) lines.push(sec);
    if (hit.transcript) {
      const t = hit.transcript.length > 1500 ? hit.transcript.slice(-1500) : hit.transcript;
      lines.push(`台词/字幕记录（你这几批真的读到过的，可能有 OCR 错字）：\n${t}`);
    } else {
      lines.push('这一部还没留下台词记录（看的时候没有烧字幕、或 OCR 没读到）。');
    }
    if (hit.chats.length) {
      const ch = chatSessionsText(hit.chats, 24).slice(-1500);
      lines.push(`看的时候在聊天里说过的话（${hit.chats.length} 条，从开片到关窗之间抓的）：\n${ch}\n（这些是当时亲口说的原文，不是现在的总结。）`);
    }
    lines.push('（这几段台词只是当时的记录，不是你现在的判断；要再说细节就以它为准，没说过的别编。）');
    return lines.join('\n');
  }
  if (action === 'find') {
    const hits = searchWatchLines({ query, max: n, file });
    if (!hits.length) return `资料库里没找到含「${String(query).slice(0, 40)}」的原话。换两个更具体的字试试；或者用 action="search" 按片名找。`;
    const rows = hits.map((h) => `- 《${h.label}》${h.id}${h.t ? ` [${h.t}]` : h.ms ? ` [${clockOf(h.ms)}]` : ''}${h.say ? '（你当时说）' : '（台词）'}${String(h.text).replace(/\s+/g, ' ').slice(0, 140)}`);
    return `资料库里对得上的原话 ${hits.length} 条：\n${rows.join('\n')}\n想回去看那一段：watch_frames(at=秒数)；看整部：action="open", bv="编号"。`;
  }
  if (action === 'forget') {
    const id = String(bv || '').trim() || (matchedEntries(lib, query)[0] || {}).id || '';
    if (!id) return '要删哪一部记下的聊天？给 bv 编号，或给 query 片名。';
    return forgetWatchChats({ bv: id, file }) ? `已删掉 ${id} 记下的看片聊天原话（时段和台词还留着）。` : `没删成：资料库里没有 ${id} 或它本来就没有聊天记录。`;
  }
  return 'action 只支持 list / search / open / find / forget。';
}

/** 一次性回填：watch-progress.json（看到哪）+ 已有观看进度（挂上）→ watch-library.json（不覆盖已有条目）。 */
export function backfillWatchLibrary({ progressFile = path.join(os.homedir(), '.dsh', 'see-now', 'watch-progress.json'), file = WATCH_LIBRARY_FILE } = {}) {
  let prog = {};
  try { prog = JSON.parse(fs.readFileSync(progressFile, 'utf8')) || {}; } catch { prog = {}; }
  const lib = loadWatchLibrary(file);
  let added = 0;
  for (const [id, v] of Object.entries(prog)) {
    if (!v || typeof v !== 'object') continue;
    const to = Math.round(Number(v.to) || 0);
    const at = Number(v.at) || 0;
    const cur = lib[id];
    if (!cur) {
      lib[id] = { title: String(v.title || ''), firstAt: at, lastAt: at, ranges: to > 0 ? [{ from: 0, to, at, ended: false }] : [], transcript: '', audioIds: [] };
      added++;
    } else if (Number(v.at) > (Number(cur.lastAt) || 0)) {
      cur.lastAt = v.at;
      cur.title = cur.title || String(v.title || '');
      if (!Array.isArray(cur.ranges)) cur.ranges = [];
      const has = cur.ranges.some((r) => Number(r.to) === to);
      if (!has && to > 0) cur.ranges.push({ from: 0, to, at, ended: false });
    }
  }
  saveWatchLibrary(lib, file);
  return { entries: Object.keys(lib).length, added };
}
