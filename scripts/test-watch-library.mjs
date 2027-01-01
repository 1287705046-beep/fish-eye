// 记忆插槽自测：node scripts/test-watch-library.mjs（只用临时目录，不碰真资料库）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-eye-lib-'));
process.env.FISH_EYE_LIBRARY_FILE = path.join(tmp, 'watch-library.json');
process.env.FISH_EYE_CHAT_FILE = path.join(tmp, 'watch-chat.jsonl');
process.env.FISH_EYE_CHAT_OFF_FILE = path.join(tmp, 'watch-chat.off');

const L = await import('../src/watch-library.js');

// 1) 记两批：时段 / 台词 / 音频 id / 播完
const BV = 'BV1TEST000001';
assert.equal(L.recordWatchBatch({ bv: BV, title: '测试片 第一话_哔哩哔哩_bilibili', from: 0, to: 45, text: '[00:01] 第一句台词 [00:20] 第二句台词', audioId: 'rec-1', at: 1000 }), true);
assert.equal(L.recordWatchBatch({ bv: BV, title: '', from: 45, to: 100, ended: true, text: '[00:50] 陌生天花板出现了', at: 2000 }), true);
let lib = L.loadWatchLibrary();
assert.equal(lib[BV].ranges.length, 2);
assert.equal(lib[BV].audioIds[0], 'rec-1');
assert.match(lib[BV].transcript, /陌生天花板/);

// 2) 前情只来自已经记下的
const recap = L.watchRecap({ bv: BV, now: 3000 });
assert.match(recap, /前情/);
assert.match(recap, /陌生天花板/);

// 3) 召回：整名、3 字、剧情 cue、原话
assert.match(L.recallWatchLibrary({ query: '上次看测试片讲了什么' }), /测试片/);
assert.match(L.recallWatchLibrary({ query: '来点感想' }), /最近看过的/);
const found = L.searchWatchLines({ query: '陌生天花板' });
assert.equal(found[0].id, BV);
assert.match(L.watchLibraryTool({ action: 'find', query: '陌生天花板' }), /00:50|陌生天花板/);
assert.match(L.watchLibraryTool({ action: 'open', bv: BV }), /测试片/);

// 4) 聊天归档 + 关窗后 3 分钟余温期
const key = 'test-key';
assert.equal(L.watchSessionStart({ key, bv: BV, title: '测试片', at: 10_000 }), true);
assert.equal(L.watchChatRecord({ key, text: '看到一半说了一句', at: 11_000 }), true);
L.finalizeWatchSession({ key, bv: BV, at: 20_000 });
lib = L.loadWatchLibrary();
assert.equal(lib[BV].chats.length, 1);
assert.equal(lib[BV].chats[0].s, 10_000);
// 关窗后 1 分钟：还在余温期
assert.equal(L.watchChatRecord({ key, text: '关窗后才发的感想', at: 20_000 + 60_000 }), true);
lib = L.loadWatchLibrary();
assert.equal(lib[BV].chats.length, 2);
assert.equal(lib[BV].chats[1].s, 10_000);
// 关窗后 4 分钟：不收了
assert.equal(L.watchChatRecord({ key, text: '太晚了', at: 20_000 + L.CHAT_TAIL_MS + 60_000 }), false);

// 5) 可删可关
assert.match(L.watchLibraryTool({ action: 'forget', bv: BV }), /已删掉/);
assert.equal(L.loadWatchLibrary()[BV].chats.length, 0);
fs.writeFileSync(process.env.FISH_EYE_CHAT_OFF_FILE, '1');
L.watchSessionStart({ key, bv: BV, at: 100_000 });
assert.equal(L.watchChatRecord({ key, text: '关了就别记', at: 101_000 }), false);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('OK: watch-library 5/5');
