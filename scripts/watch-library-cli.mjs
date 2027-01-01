#!/usr/bin/env node
// 记忆插槽（看片资料库）命令行：不打开视频，也能翻以前看过什么、当时说了什么。
//
//   node scripts/watch-library-cli.mjs list
//   node scripts/watch-library-cli.mjs search 做题王
//   node scripts/watch-library-cli.mjs open BV1xx411c7mD
//   node scripts/watch-library-cli.mjs find "陌生天花板"
//   node scripts/watch-library-cli.mjs forget BV1xx411c7mD
//   node scripts/watch-library-cli.mjs recall "上次那个视频讲了什么"
//   node scripts/watch-library-cli.mjs recap BV1xx411c7mD
//
// 资料库默认在 ~/.dsh/see-now/watch-library.json，可用 FISH_EYE_LIBRARY_FILE 覆盖。
import { WATCH_LIBRARY_FILE, watchLibraryTool, recallWatchLibrary, watchRecap } from '../src/watch-library.js';

const [action = 'list', ...rest] = process.argv.slice(2);
const arg = rest.join(' ').trim();
let out = '';
if (action === 'recall') out = recallWatchLibrary({ query: arg }) || '（资料库里没有对得上的记录）';
else if (action === 'recap') out = watchRecap({ bv: arg }) || '（还没有前情）';
else if (action === 'open') out = watchLibraryTool({ action: 'open', bv: arg });
else if (action === 'search') out = watchLibraryTool({ action: 'search', query: arg });
else if (action === 'find') out = watchLibraryTool({ action: 'find', query: arg });
else if (action === 'forget') out = watchLibraryTool({ action: 'forget', bv: arg, query: arg });
else out = watchLibraryTool({ action: 'list', limit: Number(arg) || 8 });
console.log(out);
console.log(`\n（资料库：${WATCH_LIBRARY_FILE}）`);
