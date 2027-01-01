// watch-audio.mjs —— 看片一轮的「页内直采」声音：解码、落成可回听的录音（2026-12-27）。
//
// 采集在 watch-frames.mjs 的页面助手里完成（复用 <video> 的 MediaElementSource → MediaStreamDestination →
// MediaRecorder，Opus 48 kHz 立体声）。这里只做落盘和解码：
//   · 系统回环录音（16 kHz 单声道）实测一轮会丢几十到几百毫秒，且多出纯静音分段；
//   · 页内直采两轮实测 0 掉样，和源音轨相关 0.998–0.9998。
//
// node 侧把 WebM 解成 48 kHz 立体声 WAV（听感/归档母版）和 16 kHz 单声道 WAV（转写/分析副本），
// 需要 ffmpeg（PATH 里或在 FISH_EYE_FFMPEG 指路径）。可选登记到 RealVoice 录音库
// （audio.wav + recording.json，REALVOICE_RECORDINGS 指目录）；登记失败不影响画面与高保真文件。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const DEFAULT_RECORDINGS = path.join(os.homedir(), '.dsh', 'audio-workbench', 'recordings');

/** 读环境：ffmpeg 路径、RealVoice 录音库目录、是否登记。 */
export function audioEnv(env = process.env) {
  const ffmpeg = env.FISH_EYE_FFMPEG || 'ffmpeg';
  const recDir = env.REALVOICE_RECORDINGS || DEFAULT_RECORDINGS;
  const register = String(env.FISH_EYE_AUDIO_REGISTER ?? '1') !== '0';
  return { ffmpeg, recDir, register };
}

/** 解析 16-bit PCM WAV 头（按 RIFF 块走，ffmpeg 写出的 LIST 块不会算错 data 长度）。 */
export function readWavInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let off = 12;
  let fmt = null;
  let dataBytes = 0;
  let dataOffset = 0;
  let dataSizeOffset = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 8 + 16 <= buf.length) {
      fmt = {
        formatTag: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        bitsPerSample: buf.readUInt16LE(off + 22),
      };
    } else if (id === 'data') {
      dataBytes = Math.min(size, buf.length - (off + 8));
      dataOffset = off + 8;
      dataSizeOffset = off + 4;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !dataBytes) throw new Error('WAV header missing fmt/data');
  const bytesPerFrame = (fmt.bitsPerSample / 8) * fmt.channels;
  const frames = Math.floor(dataBytes / bytesPerFrame);
  return { ...fmt, dataBytes, dataOffset, dataSizeOffset, frames, durationMs: Math.round((frames / fmt.sampleRate) * 1000) };
}

/**
 * 把 WAV 开头/结尾的静音裁掉（默认 −50 dBFS 以下算静音，头尾各留 80 ms 边）。
 * 为什么需要：上一轮结束时 watch-frames 会把画面按住，下一轮开头「被暂停了一次，已接上」会带来约 2 s 的轮前静音；
 * 原始 WebM 保持原样（含标记里的真实起止），只有给耳朵/RealVoice 的 WAV 裁边。中间的对白间隙不动。
 * 返回 { trimmed, removedLeadMs, removedTrailMs, durationMs, silent }。
 */
export function trimWavSilence(file, { thresholdDbfs = -50, padMs = 80 } = {}) {
  const buf = fs.readFileSync(file);
  const info = readWavInfo(buf);
  const base = { trimmed: false, removedLeadMs: 0, removedTrailMs: 0, durationMs: info.durationMs, silent: false };
  if (info.formatTag !== 1 || info.bitsPerSample !== 16 || !info.frames) return base;
  const bytesPerFrame = info.channels * 2;
  const thr = Math.max(1, Math.round(32767 * Math.pow(10, thresholdDbfs / 20)));
  let first = -1;
  let last = -1;
  for (let i = 0; i < info.frames; i += 1) {
    const p = info.dataOffset + i * bytesPerFrame;
    let peak = 0;
    for (let c = 0; c < info.channels; c += 1) {
      const v = Math.abs(buf.readInt16LE(p + c * 2));
      if (v > peak) peak = v;
    }
    if (peak >= thr) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { ...base, silent: true };
  const pad = Math.round((info.sampleRate * padMs) / 1000);
  const start = Math.max(0, first - pad);
  const end = Math.min(info.frames, last + 1 + pad);
  if (start === 0 && end === info.frames) return { ...base, silent: false };
  const newData = buf.subarray(info.dataOffset + start * bytesPerFrame, info.dataOffset + end * bytesPerFrame);
  const head = Buffer.from(buf.subarray(0, info.dataOffset));
  head.writeUInt32LE(newData.length, info.dataSizeOffset);
  const out = Buffer.concat([head, newData]);
  out.writeUInt32LE(out.length - 8, 4);
  fs.writeFileSync(file, out);
  const dur = Math.round(((end - start) / info.sampleRate) * 1000);
  return {
    trimmed: true,
    removedLeadMs: Math.round((start / info.sampleRate) * 1000),
    removedTrailMs: Math.round(((info.frames - end) / info.sampleRate) * 1000),
    durationMs: dur,
    silent: false,
  };
}

/**
 * WebM/Opus → 48 kHz 立体声 WAV（听感/归档母版）→ 16 kHz 单声道 WAV（给 RealVoice/ASR 的副本）。
 * 返回 { ok, wav48:{file,bytes}, wav16:{file,bytes} } 或 { ok:false, error }。
 */
export function decodeCapturedAudio({ ffmpeg, webm, wav48, wav16, timeoutMs = 180000 }) {
  try {
    if (!fs.existsSync(webm) || fs.statSync(webm).size < 64) return { ok: false, error: 'webm-empty-or-missing' };
    const run = (args) => execFileSync(ffmpeg, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // 必须带 bitexact：否则 ffmpeg 会在 fmt 和 data 之间塞一个 LIST/INFO(ISFT=Lavf…) 块（44+34 字节头）。
    // RealVoice 的 analyze/transcribe 只认 Python wave 那种 44 字节标准头，见到 LIST 会报「录音文件不完整」。
    const bit = ['-fflags', '+bitexact', '-flags:a', '+bitexact'];
    run(['-y', '-hide_banner', '-loglevel', 'error', ...bit, '-i', webm, '-vn', '-map', '0:a:0', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', ...bit, wav48]);
    run(['-y', '-hide_banner', '-loglevel', 'error', ...bit, '-i', wav48, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', ...bit, wav16]);
    const c16 = readWavInfo(fs.readFileSync(wav16));
    if (c16.dataOffset !== 44) return { ok: false, error: `wav16-not-canonical (data at ${c16.dataOffset}, expect 44)` };
    const s48 = fs.statSync(wav48);
    const s16 = fs.statSync(wav16);
    return {
      ok: true,
      wav48: { file: wav48, bytes: s48.size },
      wav16: { file: wav16, bytes: s16.size },
    };
  } catch (e) {
    const stderr = String(e?.stderr || '').trim().slice(-300);
    return { ok: false, error: `${e?.message || e}${stderr ? ` | ${stderr}` : ''}`.slice(0, 500) };
  }
}

/**
 * 把 16 kHz 单声道 s16 WAV 登记为一条 RealVoice 录音（新文件夹，uuid 由这里生成）。
 * 目录结构为 <recDir>/<uuid>/{audio.wav, recording.json}，与 RealVoice 录音库同格式；返回 recordingId 给日志/后续回听用。
 */
export function registerRealVoice({ recDir, wav16, title }) {
  let d = null;
  try {
    if (!recDir) return { ok: false, error: 'no-recordings-dir' };
    const buf = fs.readFileSync(wav16);
    const info = readWavInfo(buf);
    // dataOffset===44：只接受 RIFF/WAVE + fmt(16) + data 的标准 44 字节头（无 LIST 等额外块）。
    // RealVoice 的转写/电平分析对额外块不宽容（会报「录音文件不完整，请重新导入」），坏文件宁可不入库。
    if (!(info.sampleRate === 16000 && info.channels === 1 && info.bitsPerSample === 16 && info.formatTag === 1 && info.dataOffset === 44)) {
      return { ok: false, error: `expects canonical 16k/mono/s16 PCM WAV (44-byte header), got sr=${info.sampleRate} ch=${info.channels} bits=${info.bitsPerSample} tag=${info.formatTag} dataOffset=${info.dataOffset}` };
    }
    if (info.durationMs < 200) return { ok: false, error: `recording too short (${info.durationMs} ms)` };
    fs.mkdirSync(recDir, { recursive: true });
    const rid = crypto.randomUUID();
    d = path.join(recDir, rid);
    fs.mkdirSync(d);
    fs.copyFileSync(wav16, path.join(d, 'audio.wav'));
    const sizeBytes = fs.statSync(path.join(d, 'audio.wav')).size;
    // 标题来自网页 <title>：只当纯文本存，去掉控制字符与尖括号，避免下游按 HTML 渲染时被注入。
    const titleClean = String(title || '看片直采').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || '看片直采';
    const meta = {
      schemaVersion: 3,
      id: rid,
      title: titleClean,
      durationMs: info.durationMs,
      sampleRate: 16000,
      channels: 1,
      bitsPerSample: 16,
      sizeBytes,
      peaks: [],
      transcription: { status: 'none' },
      createdAt: new Date().toISOString(),
      revision: 1,
    };
    fs.writeFileSync(path.join(d, 'recording.json'), JSON.stringify(meta, null, 2), 'utf8');
    return { ok: true, recordingId: rid, title: titleClean, durationMs: info.durationMs, sizeBytes };
  } catch (e) {
    // 只清掉这次新建、还没写完的文件夹；不碰库里任何别的录音。
    if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e2) {} }
    return { ok: false, error: `${e?.message || e}`.slice(0, 400) };
  }
}
