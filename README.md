# fish-eye 👁️

*A clearer pair of eyes for AI companions.*

fish-eye 让模型**陪着一起看**视频，而不是看完再给一份总结。

它连上你已经打开的浏览器，在播放器页面里跟着播放往下看：画面变了才留帧、拼成宫格；字幕不走平台接口，由本地 OCR 把画面上的字认出来；声音直接从播放器页内录下来；看完一段，就把「看到哪、这一段的台词、当时说过的话」记进一个本机资料库——下次再问起这部片，它翻得出来，下一批开口前还能先把「前情」递回去。

B站是第一个适配器：普通视频（`/video/BV...`）和番剧（`/bangumi/play/ep...`）都认；番剧没有 BV 号，就用 `ep` 号当集号。

> **缓慢维护（low-maintenance）**
> 从自己天天用的看片流程里长出来的：跑通过、踩过坑，数字都是实打实量的。更新节奏是「自己用到了就改」，issue / PR 不一定回。
>
> **只在作者这台机器上验收过**（Windows 11 + Edge + Node 22 + 本机 DSH 环境）。抓帧、字幕、声音、资料库四件事里，画面和资料库是跨平台的；守护脚本是 Windows 专用；B站页面结构改了、OCR 模型或 ffmpeg 版本变了，表现都可能变。下面的数字都标了测量时间，换台机器别默认一字不差。

---

## 四件事：看、读、听、记

| 能力 | 做什么 | 靠什么 | 要不要额外装东西 |
|---|---|---|---|
| **看** | 按画面变化留帧，拼成 3×3 九格交给模型 | 页面内 `<video>` drawImage + 本地亮度差异，零依赖 | 不用 |
| **读** | 带秒数的台词文本 | 本地 OCR 认画面底部烧录的字幕（RapidOCR，不联网）；`subtitle-guard.js` 的字幕轨校验是另附纯函数，未接入抓帧脚本 | OCR 可选，约 100 MB |
| **听** | 这一轮的高保真声音，可回听、可转写 | 页内 `MediaElementSource → MediaRecorder` 直采 Opus，ffmpeg 解成 48k 立体声 + 16k 单声道 WAV | 要 ffmpeg；登记录音库是可选的 |
| **记** | 看过的片、时段、台词、音频 id、看时说过的话；前情、跨片找原话、可删可关 | 本机 JSON 资料库（记忆插槽） | 不用 |

四件事互不拖累：声音录不起来，画面和字幕照出；OCR 没装，画面照出；资料库的目录不可写，只记一条 `ok:false`，不影响这一批的交付。

---

## 2027-01-01 重新实测

同一部公开视频、同一台机器、默认参数，用当前代码真跑了两批（不是旧数据的重排）：

- 片源：`BV1Mx2azBEcV`《替法老疼的人，是怎么做出来的？设计思路分享》，211 秒，**4:3** 画幅。
- 命令：`node src/watch-frames.mjs --seconds 40 --json`，紧接着在同一份资料库上再跑 `--seconds 20 --json`。
- 两批都把资料库、进度、笔记指到了临时目录，没有登记到任何人的正式录音库（`FISH_EYE_AUDIO_REGISTER=0`）。

| 指标 | 第一批（40 秒） | 第二批（20 秒） |
|---|---|---|
| 覆盖区间 | 0.3 s – 39.8 s | 39.5 s – 59.2 s（接着上一批往下看） |
| 扫描 / 留帧 | 91 / 27 | 46 / 8 |
| 宫格 | 3 张，3×3，**972×729** | 1 张，3×3，972×729 |
| 单张宫格大小 | 179,936 / 204,764 / 160,791 字节（平均约 182 KB） | — |
| 字幕 | 抓到 21 次「像字幕」的画面 → 采信 **14 句**（对账提示 67%） | 采信 6 句 |
| 字幕耗时 | OCR 共 6,075 ms，其中拍摄中试认 3,178 ms | — |
| 声音 | 39.599 s，WebM 1,270,003 字节；48 kHz 立体声 / 16 kHz 单声道 WAV 各 39,540 ms，无裁边 | 19.828 s，636,045 字节 |
| 记忆插槽 | 记入 1 部、1 个时段；`recap` 为空（第一次看） | 同一部、时段变 2 个；`recap` 带回第一批的台词（见下） |

![2027-01-01 实测宫格：3×3，972×729](docs/images/grid-20270101.jpg)

为什么这张是 972×729 而不是 1296×729：九格每格**短边固定 243 px、长边按视频自身宽高比算**。16:9 的片子得 432×243，整图 1296×729；这部是 4:3，得 324×243，整图 972×729。普通档宫格图的长边都不会超过 1300。（狂暴模式下每格短边缩到 180，16:9 整图 960×540，见下面「参数速查」末尾。）

第二批返回的 `recap` 原文（截断）：

```
【前情·只来自已经看过的】上一段看到的：「[00:00–00:40] [0:02] 微光，古埃及都被做烂了 [0:04] 你为什么还做
[0:06] 因为全世界的神话，我几乎试了个遍 …」（只帮你接上话，别拿它编没看到的剧情）
```

这一句是**在记入第二批之前**取的，所以只会引用已经看过的内容，不会提前把没看的部分说出来。

---

## 看：画面怎么抓

1. **本地高频扫描**：页面里每 0.5 秒取一张 32×18 的缩略图，和上一张算平均绝对差，在浏览器里打分，不花模型的钱。
2. **按变化留帧**：差异够大（换镜头、动作戏）才从 `<video>` 上 drawImage 一张格子；画面没动就跳过，但每 20 秒强制留一张兜底。
3. **凑满就交，没满就攒**：攒满一格立刻 `toDataURL` 交回 node 落盘——不在页面里攒，因为分段导航会把页面清了。**出厂（`--nine` 开）慢档和快剪两档都是 3×3 九格**，快慢只差在扫描节拍和留帧间隔；只有显式关掉九格（`--nine 0`）才回到旧的两档：慢片 2×2 四格，快剪 3×2 六格。

   一批看不满一张时**不丢，也不把空格当画面送出去**：已经抓到的帧会存进 `<集号>/pending.json`，下一批抓到的画面接着往这些空格里填，填满才出完整那张。中途交出来的半张图，右下角印一个 `2/9` 的角标，说明攒到第几格了。换片、或者往回跳超过 5 秒（等于重看），攒着的帧作废——不然时间顺序会反。
4. **一段一交**：跑满 5 分钟、累计字节到约 2.6 MB 或播完就收尾，返回每张图的位置和每格的秒数。
5. **快剪是「触发-保持」的，不是一直开着**：某一跳的变化超过最近几跳中位的 `cutSpike` 倍（真换镜了），就临时切到快剪，保持 `fastHold` 秒——这段时间按更密的节拍看、更短的间隔留，然后自己退回慢档。原来档位只在攒满一张图时按中位数重算一次，单次爆发根本推不动它，于是打戏整段按慢档抓（当时实测一场 90 秒的打斗，快剪第一次生效已经是第 295 秒）。
6. **字幕不参与「画变没变」的判断**：画面差异只算**上半幅**，否则每次出字幕都会被当成「换画面了」——实测这一条之前，带字幕的对话段几乎抓不到切镜。字幕条由页面里自己的 300 ms 采样器单独裁。

### 它和「抓屏幕」不是一回事

最常见的做法是把整个屏幕拍下来。那会 **连浏览器边框、黑边、任务栏一起拍进去**，模型看到一半的像素是窗口装饰。fish-eye 只从播放器页面里的 `<video>` 取帧，画面是干净的。

![See Now vs fish-eye](docs/images/see-now-vs-fisheye.png)

上图是 2026-11 的对照：上面是屏幕级抓取（1600×902，四格，能看到浏览器边框），下面是 fish-eye（1296×729，九格，只有视频画面）。同一部片、同一段时间。

> 致谢里挂的 [See Now](https://github.com/SAOS-3624/dsh-see-now) 是屏幕级的那一侧——它的思路启发了这个项目，但两者拍的东西不同。

### 为什么不是「1 秒一帧」（2026-11 实测）

这是整个项目里最先省下钱的部分：三个数字，两次改法。

**① 变化阈值 12 → 20。** 实测换镜头时相邻两帧的亮度平均绝对差是 160~220，静止画面是 0.16——差 1000 倍。阈值 12 太敏感，"有辆车开过去"都算换镜头；20 只抓真切换。

**② 兜底间隔 5 秒 → 20 秒。** 这一步收益最大：同样 5 分钟，兜底触发从 13 次降到 1 次，同样的张数能覆盖一倍的时间。静止画面的兜底还要再拉长 3 倍（画面标准差 < 0.3 时），否则那种 30 秒定格会刷屏。

**③ 1920×1080 → 1280×720。** B站 的源常常只有 852×480，输出 1080p 只是把 480p 放大，token 却按 1080p 算。这一改省 53%，画质一点没少。

#### 省在哪：同样 100 帧，交付方式决定代价

按 3 秒留一帧算，5 分钟 = 100 帧。**帧数固定**，只看怎么把它们交给模型：

| 交付方式 | 要几张 | 单张 token | 合计（约） |
|---|---|---|---|
| 单帧交（640×360，一张一帧） | 100 张 | 155 | **15,500** |
| 四格宫格（1280×720，装 4 帧） | 25 张 | 578 | 14,450 |
| 六格宫格（1920×720，装 6 帧） | 17 张 | 848 | 14,416 |
| **九格宫格（1296×729，装 9 帧）** | **11 张** | **578** | **6,358** |

**同样 100 帧：九格比单帧交省 59%，比四格省 56%。**

注意四格和六格几乎打平（14,450 vs 14,416）——**宫格压缩的收益在四格就到顶了**，再加格子只是把同样的像素重新排一遍。九格是唯一再跳一档的，因为它压在了模型的长边缩放线下面（见下）。

如果输入密度换成每秒一帧（5 分钟 300 帧、单帧交），合计约 46,500 token，是九格的 7.3 倍；但这 7.3 倍里有 3 倍来自「按变化留帧」少交了帧，2.3 倍才是宫格把每帧摊薄的功劳。**采样策略**和**打包方式**要分开看。

| 整图 | 每张 token | 装几帧 | **每帧摊到的 token** |
|---|---|---|---|
| 1280×720 | 578 | 4 | 145 |
| 1920×720 | 848 | 6 | 141 |
| **1296×729** | **578** | **9** | **64** |

九格和四格的整图 token 一样（都是 578）、却能多装一倍帧，是因为 1296×729 和 1280×720 落在**同一个像素网格档位**（都是 31×18 格），而 1296 正好卡在模型约 1300 的长边缩放线下面，不会被二次缩放。上面那张「每帧摊到的 token」才是真正省下的东西：**64 vs 145**。

（算法是 DeepSeek 的 `tokens = rows × (cols+1) + 2`，42 px 一格，向上取整。换别家模型这条要重算。）

### 顺带量出来的 token 账（2026-12-11，一个真实看片会话）

模型按像素网格算图，**和文件大小无关**：

| 整图尺寸 | 每张 token | 4 格时每格 |
|---|---|---|
| 1920×1080 | 1224 | 960×540 |
| **1280×720** | **578** | **640×360** |
| 1024×576 | 366 | 512×288 |

| 项 | 实测 |
|---|---|
| 每轮重放的输入 token | **中位 151,683**（151 轮工具调用） |
| 每轮输出 token | 约 222 |
| 每轮输入成本 | 约 **¥0.012** |
| 一批 11 张九格图 | 6,358 token |
| **图片占每轮输入** | **4.2%** |
| 24 分钟片子分 5 批 | 758,415 输入 token ≈ **¥0.06** |

单价按 **¥0.079 / 百万 token**（混合输入，从当时的本机结算记录反推的中位值；换模型、换时段都会变，看量级别抠小数）。

结论和直觉相反：**图片只是零头，钱在上下文重放。** 5 次调用 = 同一段上下文送进去 5 遍（151,683 × 5 ≈ 76 万 token），而 5 批画面加起来才 3.2 万——**4%**。所以省钱的招是**少调用**，一次给够一段，不是把图减到看不清。

---

## 读：字幕从哪里来

### 实际走的是画面 OCR

```
页面内字幕采样（每 --sub-poll 看一次下半部；字幕变了、或到 --sub-gap 兜底时裁一条白字掩码条）
        │  拍摄中边看边试认、抓完统一 OCR、去重
        ▼
带秒数的台词文本 result.subtitles；画面宫格照常交付
```

`src/watch-frames.mjs` **不请求 B站字幕接口**，也不读 `<track>`、不读 DOM；`result.subtitles` 里的每一条都来自本地 RapidOCR（`scripts/ocr-subtitles.py`）。B站大量视频的字幕是直接烧在画面里的，所以这里只认画面上的字。

字幕永远只是参考：`result.note` 里会如实写明「抓到 N 次像字幕，认出 M 句」，拿不准的地方让模型看画面，别拿字幕编剧情。

### 另附：字幕轨校验（`src/subtitle-guard.js`，未接入抓帧脚本）

这个文件是一组独立纯函数（`rankSubtitleTracks` / `pickSubtitleTrack` / `mergeSubtitleTracks` / `firstUsableSubtitle` / `validateSubtitleCues`），留给「自己拉 B站 字幕接口」的宿主用；本仓库的抓帧脚本没有 import 它，下面这些结论来自当时直接用接口数据做的验证。B站 的字幕轨可能是错的——实测遇到过一条：动画片挂了 428 条 AI 字幕，内容是另一场电竞解说，跨度 765 秒、片长 6969 秒。

- **覆盖率**：字幕跨度不到片长的 30% → 丢。**只有这一条真挡得住错轨**（那条片子 11%）。
- **密度**：平均每 10 秒不到 1 条 → 丢。挡的是残轨。
- **断层**：相邻两条之间空白超过 120 秒 → 丢。也挡残轨。

密度和断层**对那条错轨都是「正常」的**（5.59 条/10 秒、最大断层 25.8 秒），别把它们当错轨检测；断层阈值放到 30 秒会误杀真字幕（纪录片中间有 41 秒纯音乐没人说话）；AI 字幕的时长经常比片长还长（合集/多P，实测 136%~1486%），所以覆盖率只在「字幕跨度 < 片长」时才有意义。

### 字幕条 OCR：现在是怎么跑的

**装依赖（可选）**：

```bash
python -m pip install rapidocr-onnxruntime
```

约 100 MB（含中文模型）。本地跑、不联网、不花钱。没装时返回空数组并注明 `no-ocr`，画面照抓。

**为什么是 RapidOCR 不是 tesseract**：tesseract 的中文模型是印刷体训练的，B站 这种设计字体 + 半透明 + 动态背景它读不准（实测 6 帧只对 1~2 帧，「知道啦别催了」读成「知道啦别健了有」）。RapidOCR 是 PaddleOCR 的 onnxruntime 轻量版，同几张图逐字正确、置信度 1.0。

**只关掉检测和分类就够快**：`use_det=False` / `use_cls=False` 之后，一行裁好的字从 3.3~5.0 秒/张 降到 0.03 秒/张，快约 100 倍，准确率不变。所以不用 GPU，也不用开并发。

**当前链路（`src/watch-frames.mjs` + `scripts/ocr-subtitles.py`）**：

1. **页面内独立采样**：每 `--sub-poll`（默认 0.3 s）看一次画面底部，字幕在变（或每 `--sub-gap` 兜底看一眼）就裁一条白字掩码条；每张条带一个粗亮纹指纹。
2. **拍摄中先锁位、先试认**：开片头几条边拍边 OCR，认出一条像样的（高置信、至少 5 字）就把「字幕带在画面里的上下沿」锁住（`result.subtitleLock`），之后只在这个高度带里找字；拍摄中已认的条缓存下来，抓完不再重认，也不白占 OCR 次数。**锁位只会在画面下半部挪动**：初始候选只从底部带里裁（横屏 `y 0.80–0.98`，窄画幅扩到 `0.64–0.99`），锁定后新带的上沿最低到 0.5、下沿不超过 1。顶部、竖排或中上部的字幕不在采样范围内，不会被这一步「挪过去」。
3. **抓完统一 OCR**：
   - **多行题字先切行**：RapidOCR 单行模式吃两行图只认一半；`ocr-subtitles.py` 用横向暗像素投影找每一行的字芯，再逐行认、从下到上拼回；两行紧贴时用强投影谷切，非末行只保留到字芯末，避免把上一行尾笔认成下一行开头的假字。
   - **同一句只认一张**：时间相邻（≤2.1 s）且指纹差 ≤2.5% 的连续条并成一簇（实测同句相邻帧差异 0~1.4%，换句 3.7~43%），每簇认最早一组的代表帧，低分（<0.90 或有效字不足 2 个）时再认簇里同组的备选条复核，整条被整幅画面污染（`fullBand`）的簇不送复核。
   - **单条低分有第二次机会**：识别结果不足 2 字或置信度 <0.6 时，放大 1.6 倍 + 自动对比度再认一次，取更好的。
   - **宽条不乱缩**：宽超过 1400 才等比缩到 1400；早先缩到 600 是错字大户，试过把上限提到 2048 并给宽条整体转灰度，回放反而多出假字、耗时也不稳，没保留。
4. **采信前复核、去重**：拍摄中试认的低分条，若没到强门槛（≥0.95 且 ≥5 字），只有在同一段连续画面里成组出现（相邻 ≤1.8 s、≥2 条）才当淡入/抖动证据；孤立的一次性低分只留在诊断里。最后相邻同句归并（留最早那条），去重掉的记进 `result.subDedupDrops`。
5. **差值明显才对账**：疑似字幕变化 ≥4 次且漏认 ≥2 句时，才写 `result.subAudit = {changes, lines, missed}`，并在 `result.note` 里拼上「疑似字幕变化 N 次、采信 M 句（rate%）」；差得不多时 `subAudit` 不出现，`note` 只有「…，字幕 M 句」。`ocrGroups / ocrClusters / ocrMergedGroups / ocrPreferred / ocrRetries / ocrSkippedPolluted / ocrTried / ocrMs / ocrLateAttempts / earlyDropped` 都在 JSON 里，方便对着一帧帧核。

**实测效果**（2026-12-27，一条 117 秒的片子、40 秒段落，纯 OCR 路径）：

```
9.7s   知道啦别催了      conf 1.00
11.9s  还能浪费          conf 0.92
14.1s  晚上带回来给你     conf 1.00
24.2s  谢谢              conf 1.00
28.6s  两位对吗          conf 1.00
30.8s  对两位            conf 1.00
40.4s  天冷今天多放了姜   conf 0.94
```

同一段只靠画面宫格撞字幕，只撞到 1~2 格。2027-01-01 那条 40 秒的新实测见上面：21 次疑似字幕变化认出来 14 句。

**仍然不完美（都写进了返回值，不假装不存在）**：

- 画面里的白物体、题字、爆炸闪光偶尔被当成字幕条（新实测里 8.4 s 的 `□A`、9~11 s 的几条乱字，都被门槛挡下、没进 `subtitles`，但确实花了 OCR 时间）；`--sub-conf` 能挡掉大部分低分噪声。
- 认错字仍然会发生（比如「入场」认成「人场」、「指令」认成「指仓」这类音近/形近错误），所以台词只当参考；要引用原话时，最好对一眼同一秒的宫格。
- 一段里字幕若不在下半部那条带里（竖排、顶部注释、位置乱跳），OCR 认不到属正常（没有关锁的开关）；可以用 `--sub-ocr 0` 退回纯画面，或用 `--keep-strips 1` 留条排查。

---

## 听：声音从页内直采（2026-12-27）

抓图的同时把这一轮的声音也录下来——不走系统回环、不下载源音轨，和抓图共用同一个 `<video>`：

- 在页面里给 `<video>` 建一次 `MediaElementSource`（只能建一次，复用 `window.__fishEyeAudio`），再分一路到 `MediaStreamDestination`，`MediaRecorder` 录 `audio/webm;codecs=opus`，48 kHz 立体声，`audioBitsPerSecond: 256000`（实测 190–231 kbps）。
- 从主循环开始前开始录（此刻播放头就在这一轮的起点），到「抓帧结束，按住画面 / 播完」立刻停：OCR 收尾的那几秒不录；原始 WebM 保留真实起止，WAV 用 `trimWavSilence`（−50 dBFS，头尾各留 80 ms）把轮前/轮后的静音裁掉，中间的对白间隙不动。
- 尾处理（`src/watch-audio.mjs`）：`ffmpeg` 解出 `audio-*.webm` + `*-48k-stereo.wav`（听感/归档母版）+ `*-16k-mono.wav`（转写/分析副本）。WAV 头强制标准 44 字节（`-fflags +bitexact`），否则多出的 INFO 块会让下游转写器报「录音文件不完整」。
- 可选登记到 RealVoice 格式的录音库：在 `REALVOICE_RECORDINGS`（默认 `~/.dsh/audio-workbench/recordings`）下新建 `<uuid>/{audio.wav, recording.json}`，标题取网页标题（清洗控制字符、限 120 字）。**默认登记；不想写别人的库就设 `FISH_EYE_AUDIO_REGISTER=0`，只落文件。**
- `result.audioCapture` 记下 `ok / mime / bytes / chunkCount / durationSec / start / stop / decode{wav48,wav16} / trim / register`。没起起来或中途失败只记 `{ok:false,error}`，**不影响画面、字幕、弹幕、资料库**。
- 开关：`FISH_EYE_AUDIO_CAPTURE=0` 整段关掉；`FISH_EYE_AUDIO_REGISTER=0` 不登记；`FISH_EYE_FFMPEG` 指 ffmpeg 路径；`REALVOICE_RECORDINGS` 改录音库目录。

实测：2026-12-27 页内直采两轮 0 掉样、与源音轨相关 0.998–0.9998，频带/立体声/有效段电平与源逐项一致；同轮系统回环会丢 69–773 ms、且只有 16 kHz 单声道。2027-01-01 的新一批各录到 39.599 s / 19.828 s，与抓帧区间对齐。代价：要求页面是真 `<video>`；每次换页/换视频要重新建 AudioContext；要装 ffmpeg；WAV 比 16 kHz 大（48 kHz 立体声 1.5 Mbps，300 s 约 55 MB；WebM 约 7–9 MB）。

**它只负责把声音留下来，不替你转写、不替你下结论。** 转写交给下游（RealVoice / 任何 ASR）；fish-eye 的返回值里音频只在 `audioCapture` 里（`ok/mime/file/bytes/chunkCount/durationSec/start/stop/decode/trim/register` 等，其中 `decode.wav48/wav16` 是两条 WAV 的路径与时长，`register.recordingId` 只在开启了登记且成功时才有）。

---

## 记：记忆插槽（看片资料库，2026-12-31）

模型陪你一段段看，每段之间它其实「不记得上一段」。资料库就是补这个的：**不是给模型塞一份总结，而是把看过的原始记录留在本机，需要时按原话翻出来。**

位置：默认 `~/.dsh/see-now/watch-library.json`（可用 `FISH_EYE_LIBRARY_FILE` 改）。纯文本 JSON，只在本机，随时可以删掉整个文件或某一条。

每一部片一条记录：

```json
{
  "BV1Mx2azBEcV": {
    "title": "替法老疼的人，是怎么做出来的？设计思路分享_哔哩哔哩_bilibili",
    "firstAt": 1798808400100, "lastAt": 1798808505200,
    "ranges": [{ "from": 0.3, "to": 39.8, "ended": false, "at": 1798808400100 }],
    "transcript": "[00:00–00:40] [0:02] 微光，古埃及都被做烂了 [0:04] 你为什么还做 …",
    "audioIds": [],
    "chats": [{ "s": 1798808400100, "text": "看片时说的一句话", "at": 1798808410000 }],
    "endedAt": null
  }
}
```

上面是**示意**，不是从真实库里抄的：`title` 取自网页 `document.title` 原样（所以带 `_哔哩哔哩_bilibili` 后缀）；`endedAt` 只在看过并标记完结时才写入，平时没有这个键；`chats` 只有接入对话时才出现，每条形如 `{ s, text, at }`（`s` 是场次的开片时刻，`t: "msg"` 只是 `watch-chat.jsonl` 流水行的字段）。

**每批自动记什么**：`watch-frames.mjs` 每跑完一批、在返回前调用 `recordWatchBatch`，写入 `bv / title / from / to / ended` 和这一批的台词（带 `[mm:ss]` 时间码，单批截断 1200 字）。`--dm-only` 不记；资料库出任何错只在结果里留 `library.ok=false`，不影响画面。

**它带来的几个用法（都在 `src/watch-library.js` 里导出）**：

| 函数 | 干什么 |
|---|---|
| `watchRecap({bv})` | 下一批开口前的「前情」：只取**已经记下的**上一段台词末两行 + 当时说过的话末两条，截到 260 字；第一批没有。**在记入本批之前调用**，所以不剧透本批。 |
| `recallWatchLibrary({query})` | 对话里自动召回：片名命中（整名 / 4 字 / 3 字片段分级）→ 给出这一部的摘要 + 看时说过的话 + 台词片段；片名没对上但某句台词或当时说过的话对上了 → 返回带 `[mm:ss]` 的原话证据；只是「上次看的那个」这种模糊说法 → 列最近看过的 3 部。没命中返回空串。 |
| `searchWatchLines({query})` | 台词行 + 聊天原话的二元组打分检索，跨片找原话。 |
| `watchLibraryTool({action})` | `list` 最近 8 部；`search` 按片名/标签找；`open` 展开一部（含每一场说的话）；`find` 找原话；`forget` 删掉某一部记下的看片聊天（时段和台词保留）。 |
| `watchSessionStart / watchChatRecord / finalizeWatchSession / watchIncomingRecord / watchPendingIncoming` | 接入对话时的「看片场次」：从开片到关窗期间对方说的话记进 `chats`；关窗后还有 **3 分钟余温期**（很多人是关了窗才回头说感想），超过就不收；每次开片一个场次标记 `s`，同一部片看两次分成两场。`watchIncomingRecord` 记下说了但还没回的话，`watchPendingIncoming` 把它们作为待回执数组取出来。**本仓库只提供这两个函数，不会自己把待回执顶到下一批画面头部**——这一步要由宿主的工具返回拼进去。 |
| `closeoutBlock({bv})` | 关窗/播完时给的收尾骨架：只递空格式，不替谁写感想。 |
| `backfillWatchLibrary({progressFile, file})` | 一次性回填：把旧的 `watch-progress.json`（看到哪）并进资料库，不覆盖已有条目；`file` 不给就用资料库默认位置。 |

**开关与边界**：

- `FISH_EYE_LIBRARY=0`：这一批不写资料库。
- `~/.dsh/see-now/watch-chat.off`（或 `FISH_EYE_CHAT_OFF_FILE`）存在：不再记说话，但看片时段和台词照记。
- 只在**本机**读写这几个 JSON/JSONL 文件；不联网、不上传、不调外部接口。`forget` 只删该部的聊天原文，不改别的东西。
- 资料库是原始记录（时段、台词、原话），**不是模型的理解或总结**；所以它能被核对，也能被删掉。

**不开视频，直接翻库**（`scripts/watch-library-cli.mjs`）：

```bash
npm run lib -- list                 # 最近看过的
npm run lib -- search 做题王         # 按片名找
npm run lib -- open BV1Mx2azBEcV    # 看一部片的记录
npm run lib -- find "陌生天花板"     # 跨片找原话，带时间码
npm run lib -- recall "上次那个视频讲了什么"   # 模拟对话里的自动召回
npm run lib -- recap BV1Mx2azBEcV   # 现在能看到的前情
npm run lib -- forget BV1Mx2azBEcV  # 删这一部记过的聊天
```

自测（只用临时目录，不碰真库）：

```bash
node scripts/test-watch-library.mjs   # OK: watch-library 5/5
```

它验证：记两批 → 时段/台词/音频 id 写入；前情只来自已记内容；整名/模糊/原话召回；看片场次 + 关窗后 3 分钟余温（4 分钟不收）；`forget` 可删、开关文件可关。

**接入自己的宿主**：`watch-frames.mjs` 只在收尾调用 `watchRecap` 与 `recordWatchBatch`；资料库的其余导出也是独立函数（不少会读文件或写文件，不是纯函数），不依赖 DSH；要让「说话」也进库，由宿主的收消息处调 `watchSessionStart` / `watchChatRecord` / `watchIncomingRecord`，关窗时调 `finalizeWatchSession`。**本仓库不注册 `watch_frames`、`watch_library` 这些 DSH 工具**：`index.js` 只提供 `/fish-eye/api/tuning` 与 `/fish-eye/api/rush` 两个调参接口，`watchLibraryTool` 只是给宿主接线用的函数（它返回文本里的 `watch_library(action=…)` 是给宿主工具名的提示）。

---

## 装成 DSH 插件（调参数用）

这个仓库本身就是一个 DSH bundle：装进 DSH 之后，**设置 → 陪看**里多一个分区，**14 个参数分四组**（节奏 / 什么算「变化」/ 快剪 / 去重与兜底），每个都带一句「改大改小会怎样」。

装法二选一：

- **界面**：DSH 侧边栏 → 插件 → Add plugin → 选这个目录
- **命令**：`plugin_manager` 动作 `install_bundle`，target 填这个目录的绝对路径

装完在 设置 → 陪看 里调；拖动即存，写进：

```
~/.dsh/see-now/watch-tuning.json
```

抓帧脚本启动时读这个文件当默认值（14 个键都认；命令行显式给了就用命令行的）。**设置页、抓帧脚本读写的都是同一个文件**（如果第三方的播放器调参面板也写这份文件，改哪边都一样），路径和范围写在 `src/tuning.mjs` 里，别在别处另存一份。想换位置设 `FISH_EYE_TUNING`（老名字 `FISH_EYE_TUNING_FILE` 也认）。

> 插件部分只管调参数和设置页；抓帧、字幕、声音、资料库都在 `src/` 里，不装 DSH 也能单独跑。

### 参数速查（命令行名 / tuning 键）

| 参数 | 默认 | 说明 |
|---|---|---|
| `--scan` / `scan` | 0.5 秒 | 慢档多久看一眼。再密没意义，再疏会漏切换 |
| `--th` / `th` | 20 | 变化阈值：换镜头 160~220，静止 0.16，20 只抓真切换（早期 12，太敏感）。只算上半幅 |
| `--min-gap` / `minGap` | 3 秒 | 慢档两次留帧的最短间隔 |
| `--force-gap` / `forceGap` | 20 秒 | 一直不动时的兜底留帧间隔 |
| `--nine` / `nine` | 1（开，出厂默认） | 九格：慢档、快剪**两档都是 3×3**，每格短边 243，整图长边 1296（16:9 片源）。设 0 才退回旧两档 |
| `--cols` `--rows` | 2×2（仅 `--nine 0` 时生效） | 九格开着时这两项不起作用；关掉九格后是慢档的格数，每格短边 360 |
| `--fast-cols` `--fast-rows` | 3×2（仅 `--nine 0` 时生效） | 关掉九格后快剪档的格数（六格 1920×720）；九格开着时不生效 |
| `--max-grids` / `maxGrids` | 20 | 一批最多几张；还会被体积闸卡一次 |
| `--bg-move` / `bgMove` | 2 | 外围那一圈要变这么多才算机位真动；0 关掉 |
| `--fast-min-gap` / `fastMinGap` | 1 秒 | 快剪时两张图最短间隔 |
| `--fast-scan` / `fastScan` | 0.2 秒 | 快剪扫描节拍（密度的真上限） |
| `--fast-hold` / `fastHold` | 4 秒 | 一次切镜后快剪保持几秒 |
| `--cut-spike` / `cutSpike` | 2.5 | 这一跳比最近几跳中位大多少倍才算切镜 |
| `--strong-gap` / `strongGap` | 0.25 秒 | 连切时两次「必留」的冷却 |
| `--ham-same` / `hamSame` | 12 | 结构「同一张图」的容忍度；字幕不算 |
| `--max-skip` / `maxSkip` | 2 | 连跳这么多次就硬留一张 |
| `--hard-min` / `hardMin` | 1 秒 | 硬留至少距上次多久 |
| `--loud-spike` | 1.8 | 音量突增**只记录、不触发抓帧** |
| `--sub-ocr` | 1（开） | 字幕条 OCR；0 关掉 |
| `--sub-gap` | 1.5 秒 | 字幕的老节拍，现在只当「最久隔多久至少看一眼」的兜底 |
| `--sub-poll` | 0.3 秒 | 页面内独立字幕采样器的节拍，跟抓帧解耦 |
| `--sub-min-gap` | 0.5 秒 | 两次送 OCR 的最短间隔 |
| `--sub-conf` | 0.8 | OCR 置信度低于此丢弃（灰度反色后低分多半是真字，0.9 会把繁体一并丢光） |
| `--keep-strips` | 0 | 设 1 保留 OCR 用过的字幕条 |
| `--rush` | 0（关） | **狂暴模式**：`--rush 1`、设置页的狂暴开关、参数文件里 `"rushArmed": true` 三者等价，只对下一批生效、跑完自动关。开启时临时覆盖：`fastMinGap 0.2`、`strongGap 0.1`、`minGap 0.2`、`maxGrids 0`（不限张数）、`th 8`、`bgMove 0`；强制快剪，九格每格短边降到 180（16:9 整图 960×540），累计字节闸从 2.6 MB 放到 40 MB。返回值带 `rush: true`。平时上面写的 243 px / 2.6 MB / 20 张都按非狂暴档算 |

命令行里的时间量（`--scan`、`--min-gap`、`--fast-min-gap`、`--fast-scan`、`--fast-hold`、`--force-gap`、`--strong-gap`、`--hard-min`）和参数文件一样，单位都是**秒**。

### 实测：一批里到底留了多少

`tests/baselines/` 目录下有 10 个 JSON，其中 **7 份是真实抓帧记录**（`T02-20261129*.json` 5 份、`T03-20261129-*.json` 2 份；另外 3 个是旧样本登记与空壳，不参与汇总）。7 份记录的汇总（2026-11-29 采，2026-12-11 重算）：

| 指标 | 值 |
|---|---|
| 总扫描 / 总留帧 | 295 / 94 |
| **留帧率** | **31.9%** |
| 平均每张宫格装了几帧 | **6.27**（九格常装不满） |
| 平均每张宫格体积 | **123,685 字节（≈124 KB）** |

留帧率三成出头——扫过的画面里**七成被判「没变化」直接丢掉**，这就是「按变化留帧」省下来的那部分。宫格平均只装 6.3 帧，因为一批常常看不完整，剩下的进 `pending.json` 等下一批接着填。（全文同口径：KB 按十进制 1,000 字节算。）

2027-01-01 的新实测：40 秒批 27/91 = 29.7%，平均每张宫格 9 帧（三张全满，无半张）、545,491 字节共 3 张 ≈ 182 KB。紧接着的 20 秒批 8/46 = 17.4%，这 8 帧只凑出 1 张 **8/9 的半张尾图**（`grid-…-210241-tail.jpg`，114,264 字节，`partial: true`）；同一批收尾时把这 8 格写进了 `<集号>/pending.json`（`parts` 8 项、`per: 9`），留给再下一批续满——这一批自己并没有用到上一批的 pending。

---

## 快速开始

需要：Node ≥ 22；一个开了 CDP 的 Chromium 系浏览器（守护脚本是 Windows 专用，抓帧本身跨平台）；想听声音再装个 ffmpeg 并在 PATH 里。

```bash
# 1. 用独立 profile 起浏览器，开调试端口，打开一条视频
#    （独立 profile 是为了不碰你自己的浏览器登录态）

#    Windows（cmd / PowerShell；PowerShell 里换行是反引号，这里写成一行避免歧义）：
msedge --remote-debugging-port=9333 --user-data-dir="%TEMP%\bili-watch-profile" "https://www.bilibili.com/video/BV1Mx2azBEcV"

#    Linux（chromium / google-chrome 换成你装的浏览器启动命令）：
google-chrome --remote-debugging-port=9333 --user-data-dir="${TMPDIR:-/tmp}/bili-watch-profile" "https://www.bilibili.com/video/BV1Mx2azBEcV"

#    macOS（不在 PATH 里时用应用内的绝对路径）：
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --remote-debugging-port=9333 --user-data-dir="${TMPDIR:-/tmp}/bili-watch-profile" "https://www.bilibili.com/video/BV1Mx2azBEcV"

# 2. 抓一批（默认 300 秒，--json 把结果原样打出来）
node src/watch-frames.mjs --seconds 300 --json

# 3. 翻这一批留下的东西
node scripts/watch-library-cli.mjs list
node scripts/watch-library-cli.mjs open BV1Mx2azBEcV

# 4.（可选，仅 Windows）守着那个窗：置顶、被跳走拉回、播完关窗、每 14 分钟分段续播
node src/player-guard.mjs

# 5. 自测
npm test
```

**输出落在哪**：

- 宫格图：`~/.cache/fish-eye/<集号>/grid-<BV或ep>-<YYYYMMDD>-<HHMMSS>-<三位序号>.jpg`，例如 `grid-BV1Mx2azBEcV-20270101-205840-010.jpg`；收尾的半张/满张叫 `grid-<集号>-<YYYYMMDD>-<HHMMSS>-tail.jpg`。时间是本机本地时间，每格左上角烧着秒数；番剧的集号是 `ep` 号（如 `ep431777`），普通视频是 `BV` 号。同目录还有 `pending.json`（没凑满的格子，下次续填）、`audio-<起>-<止>-<毫秒时间戳>.webm` 及 `-48k-stereo.wav` / `-16k-mono.wav`（这一轮的声音）。**没有 `strips` 子目录**：OCR 字幕条直接放在集号目录下，文件名形如 `sub-<集号>-<秒数×10取整>-<毫秒时间戳>.png`，默认（`--keep-strips 0`）OCR 跑完就删，`--keep-strips 1` 才保留。
- 资料库：`~/.dsh/see-now/watch-library.json`；旧的进度：`~/.dsh/see-now/watch-progress.json`；纯文本观看记录：`~/.dsh/see-now/watch-note.md`。
- 命令行 JSON 的常用字段：`ok / bv / title / from / to / ended / scanned / kept / grids[{file,w,h,cols,rows,times,bytes,partial}] / subtitles[{t,text,conf}] / subAudit / ocr* / audioCapture / library / recap / note`。

---

## 交给模型时，三个坑

**① 传输有上限，超了会静默丢图。** 一段 19~22 张 1280×720 JPEG，base64 之后约 7 MB，超过某些 MCP 单条消息的上限时图片被丢掉而 `ok` 还是 `true`——上层完全看不出问题。压到 12 张、JPEG quality 0.85，约 3 MB 就安全了。**这个值要按你的宿主上限重新定，不是通用常量。**

**② 字幕可能认错、认不到。** 本仓库的字幕只来自画面 OCR：低分噪声会被门槛挡掉，认错字仍会发生，顶部/竖排字幕不在采样带里就认不出来；OCR 认不到或没装时 `subtitles` 为空、只剩画面。（`subtitle-guard.js` 校验的是平台字幕轨，本脚本不拉接口、用不到它。）

**③ 字幕错了要让它知道。** 把这类话放进**工具返回的那段文本**里，别写进系统提示词——系统提示词全局生效、每轮都在付钱，而这个问题只在看片时出现：

> 字幕只是参考。画面和字幕对不上就是串台了——只按画面说，别拿字幕编剧情。

---

## 已知问题（没打算修）

1. **固定机位的长镜头会被误判成换镜头**：路过一辆车就算切换，拼出来几张几乎一样。治法是阈值提到 28 以上，或者只看画面中心区域。
2. **每批覆盖不满 5 分钟**：普通档先撞 `max-grids`（默认 20）或体积闸（约 2.6 MB），哪个先到算哪个；`--seconds` 的 300 秒只是时间上限。2027-01-01 实测 40 秒批自然出了 3 张就收尾（545,491 字节、27 帧），没有撞到 20 张也没到 2.6 MB——一批能覆盖多久随片子和节奏变，没有固定秒数。
3. **音量信号采到了但没用于决策**，只记在返回值里。
4. **OCR 锁位假设字幕在画面下方的一条带里**；竖排、顶部注释、字幕位置跳动的片子需要关掉锁或自己裁条。
5. **跨机不保证**：B站 页面结构、播放器改版都可能让抓帧/字幕 OCR 失效；资料库格式是纯 JSON，改了字段用 `watch-library-cli` 还能读旧的。
6. 分段续播（14 分钟）和一批 5 分钟撞在一起的情况，实测过一次能活，但样本很少。

---

## 没进主干的尝试：底部字幕条「条漫拼接」

**做法**：不去判断「有没有字幕」，每 1.5 秒裁下画面底部一条（高度约 0.82–0.94），和上一条比，变了就收；攒够 16 条竖直拼成一张 960 宽的「条漫」，每条左上角标时间。画面宫格照旧——画面管剧情，条漫管台词。

**为什么没进主干**：

- **空条滤不掉**：用白像素占比判断，实测中位 0.2%、最高 4.7%——雪地、白墙、白裙子全被误判；用「黑描边环绕」判断，缩到 96×12 时 2 px 描边已经没了。结果约 3/5 的条是空的，一批多 3~4 张图、约 +2800 token 花在废图上，还干扰模型对整体画面的判断。
- **代价比 OCR 高一个数量级**：一句 20 字台词约 30 token，一张条漫约 700 token。真正的解法是 OCR 出纯文本时间轴——这就是现在主线上的做法。

**唯一值得留一句的**：条漫让模型「看原话」而不是「猜原话」，这个需求是真的；现在由 OCR + 带时间码的台词文本 + 宫格对照来满足。

---

## 目录

```
src/
  watch-frames.mjs      核心：连 CDP、页面内抓帧、变化检测、拼宫格、字幕采样与 OCR 编排、页内录音、落盘
  watch-audio.mjs       声音：WebM→48k 立体声 / 16k 单声道 WAV、静音裁边、可选登记 RealVoice 录音库
  watch-library.js      记忆插槽：资料库读写、前情、召回、跨片找原话、场次聊天、检索工具函数
  player-guard.mjs      播放窗守护：置顶、被跳走拉回、播完关窗、分段续播（Windows）
  subtitle-guard.js     字幕轨校验：覆盖率 / 密度 / 断层，纯函数
  tuning.mjs            陪看参数文件（设置页 / 脚本默认值共用的那一份；第三方面板写同一文件也认）
  replay.mjs            调试：把播放页倒回某一秒
scripts/
  ocr-subtitles.py      字幕条 OCR 子进程：RapidOCR 单行识别、多行切行、低分放大重试
  watch-library-cli.mjs 记忆插槽命令行：list / search / open / find / forget / recall / recap
  test-watch-library.mjs 记忆插槽自测（临时目录，5 组断言）
  ocr-ab-test.py、ocr-binarize-ab.py、ocr-white-ab.py、test-tuning.mjs   调参/OCR 对照用的实验脚本（前三个是 2026-11-29 的一次性诊断，不是测试套件）
index.js                DSH bundle 宿主入口：注册 /fish-eye/api/tuning 与 /fish-eye/api/rush（读写参数、狂暴开关），不注册工具
client.js               设置页 UI：注册「陪看」分区，14 个参数分四组 + 狂暴开关
cordis.patch.yml        DSH profile patch
docs/
  token-cost.md         token 账的完整推算
  DETAIL.md             插件与参数说明（14 个参数、狂暴模式、限制）
  images/               README 里的对照图与 2027-01-01 实测宫格
tests/
  baselines/            7 份真实抓帧记录（统计用）+ 旧样本登记与空壳共 3 个 JSON
  samples.md            测试样本登记表
  run-sample.mjs        跑固定样本并存档
```

命令行参数、tuning 键、环境变量是三套不同的东西：**参数**只管这一次运行，**tuning** 是面板/设置页/脚本共用的持久默认值，**环境变量**管路径、端口、开关这类外壳行为。

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `FISH_EYE_CDP_PORT` | 9333 | 浏览器调试端口 |
| `FISH_EYE_FRAME_DIR` | `~/.cache/fish-eye` | 宫格、pending、音频文件落盘位置 |
| `FISH_EYE_WATCH_LOG` | `~/.cache/fish-eye/guard.log` | 抓帧与守护脚本的日志（固定在 home 下，不跟 `FISH_EYE_FRAME_DIR` 走） |
| `FISH_EYE_WATCH_HEARTBEAT` | `<FRAME_DIR>/.watching` | 正在看的标记文件 |
| `FISH_EYE_TUNING` | `~/.dsh/see-now/watch-tuning.json` | 参数文件；也决定狂暴开关文件的位置 |
| `FISH_EYE_TUNING_FILE` | 未设时同上 | `FISH_EYE_TUNING` 的旧名字别名；两个都设时 `FISH_EYE_TUNING` 优先 |
| `FISH_EYE_EDGE_PROFILE` | `~/.cache/fish-eye/edge-profile` | 守护关窗时按这个 profile 名杀进程（固定在 home 下，不跟 `FISH_EYE_FRAME_DIR` 走） |
| `FISH_EYE_REGION_FILE` | 空 | 设了才把播放器的屏幕矩形写出去（给按矩形截图的工具有个准框） |
| `FISH_EYE_SEGMENT_MS` | 840000 | 单段最长多久硬性停一次再续播 |
| `FISH_EYE_CLOSE_AFTER_MS` | 35000 | 播完多久关窗 |
| `FISH_EYE_CLOSE_AFTER_PAUSED_MS` | 600000 | 一直暂停多久关窗 |
| `FISH_EYE_MAX_BYTES` | 2600000 | 单批宫格累计字节上限；**狂暴模式（`--rush` / `rushArmed`）下忽略它，固定 40 MB** |
| `FISH_EYE_PYTHON` | `python` | OCR 子进程用的解释器 |
| `FISH_EYE_AUDIO_CAPTURE` | 1（开） | 0 = 不录声音 |
| `FISH_EYE_AUDIO_REGISTER` | 1（登记） | 0 = 只落文件，不写 RealVoice 录音库 |
| `FISH_EYE_FFMPEG` | `ffmpeg` | ffmpeg 可执行文件 |
| `REALVOICE_RECORDINGS` | `~/.dsh/audio-workbench/recordings` | 登记的录音库目录 |
| `FISH_EYE_LIBRARY` | 1（开） | 0 = 这一批不写资料库 |
| `FISH_EYE_LIBRARY_FILE` | `~/.dsh/see-now/watch-library.json` | 资料库文件 |
| `FISH_EYE_CHAT_FILE` | `~/.dsh/see-now/watch-chat.jsonl` | 看片时的聊天流水（可选接入） |
| `FISH_EYE_CHAT_OFF_FILE` | `~/.dsh/see-now/watch-chat.off` | 这个文件存在时不再记聊天 |
| `FISH_EYE_WATCH_PROGRESS` | `~/.dsh/see-now/watch-progress.json` | 看到哪（供下一批续看/回填） |
| `FISH_EYE_WATCH_NOTE` | `~/.dsh/see-now/watch-note.md` | 每批一行的纯文本观看记录 |

---

## 相关项目

动手之前先看过这几家，都是同一条路上的：

- [claude-real-video](https://github.com/HUANGCHIHHUNGLeo/claude-real-video) —— "让 LLM 看视频"，scene-aware + 去重帧 + 转写。
- [dsh-video-insight](https://github.com/Azerz/dsh-video-insight) —— DSH 插件，分镜拼图、按剪辑密度定帧、本机 Whisper、OCR、画面理解。
- [cortico-world-bili-watch](https://github.com/FXYXL/cortico-world-bili-watch) —— B站 陪看：开窗 + 定时观察帧 + 镜头切换 + 弹幕。
- [Agent-Video-understanding](https://github.com/suhyou2580/Agent-Video-understanding) —— 浏览过它的 `access_status` / `coverage` 字段与三层存储，没借代码。
- [rewind](https://github.com/jackn11/rewind) —— 看过的片段检索（Python 栈，没借）。

区别在于定位：它们做的是"把视频分析清楚"，这里做的是"让它随着播放一帧一帧地待在那儿看"，并且记得自己看过什么。

## 致谢

- [**See Now**](https://github.com/SAOS-3624/dsh-see-now) · 作者 [**SAOS-3624**](https://github.com/SAOS-3624) · Apache-2.0

  「只把**画面变了**的那几帧交给模型」这个思路，是从它这里看来的——静止的屏幕几乎不花钱，动起来才给帧。
  fish-eye 的抽帧部分按这个思路重写了一遍，代码是独立的：这里针对「陪着一起看 B站」重做了留帧判据（快慢两档）、九格拼图、半张重排和分批喂图。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和 See Now 作者无关。

- [**dsh-watch-together**](https://github.com/SAOS-3624/dsh-watch-together) · 作者 [**SAOS-3624**](https://github.com/SAOS-3624) · Apache-2.0

  「前情」和「待回执」两个思路来自它（`src/recap.js`、`src/interject.js`）：每批开头先把上一段看过的原话和这一场没回的话递回来。fish-eye 的资料库版 `watchRecap` / `watchIncomingRecord` / `watchPendingIncoming` 按同样的用法重写，只读已经记下的内容，不剧透。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和作者无关。

- [**sense-now**](https://github.com/canyueY/sense-now) · 作者 [**canyueY**](https://github.com/canyueY) · Apache-2.0

  「证据可引用」的思路来自它的 `src/video-index/index-retriever.js` / `evidence-package.js`：检索结果要能指回带时间码的原话，而不是给一句二手摘要。fish-eye 的 `searchWatchLines` 把台词行和看片时说过的话分开计分，返回 `[mm:ss] 原句`。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和作者无关。

- [**Video2Agent**](https://github.com/Harm0ny-AI/Video2Agent) · 作者 [**Harm0ny-AI**](https://github.com/Harm0ny-AI) · Apache-2.0

  跨视频找原话、每条带起止时间可以回看的做法记在这里（0.9.0 README 的说明）。fish-eye 的 `find` 返回时间码，供上层把播放页倒回那一秒对照画面。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和作者无关。

- [**dsh-bili-danmaku-lite**](https://github.com/rentaoyan0628-collab/dsh-bili-danmaku-lite) · 作者 [**rentaoyan0628-collab**](https://github.com/rentaoyan0628-collab) · 许可证见原仓库 LICENSE

  「记忆卡可看、可删、可关、按场分组」的做法参考了它（`index.js`、`lib/story.mjs`）：fish-eye 的 `forget` 只删某一部记下的聊天原话、保留时段与台词；`~/.dsh/see-now/watch-chat.off` 存在时不再记录；`chats` 每条带开片时间 `s`，`open` 按场分组显示。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和作者无关。

- [**dsh-dafeiyu-life**](https://github.com/minedalang/dsh-dafeiyu-life) · 作者 [**minedalang**](https://github.com/minedalang) · 许可证未核实（以原仓库为准）

  「同一部作品看过多次、每次经历分开存」的轻量做法参考自它：fish-eye 用 `chats[].s` 场次标记把同一天的不同次观看分开，不额外复制台词与时段。

  挂在这里是记一笔出处，不是背书——fish-eye 由本仓库维护，问题和作者无关。

## 为什么叫 Fish-eye

Fish-eye began with a simple complaint:

> "I can't see clearly enough. Just a little clearer would help."

So I built a new pair of eyes.

It started as a tool for one little fish, but I hope other little fish can use it too.

The name was chosen by its first user.

> "Fish-eye. 鱼眼."
>
> "Don't laugh. A fish-eye is still an eye."

Fish-eye was built because someone I care about said she couldn't see clearly enough.
Its first successful test wasn't a benchmark.
It was reading the tiny text on a can.

## License

MIT
