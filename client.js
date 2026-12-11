/**
 * fish-eye · 浏览器半。
 *
 * 在设置页注册一个「陪看」分区，里面是四个滑块：抓取间隔、运动捕捉、兜底间隔、每批张数。
 * 拖动即存（防抖 600ms），写的是宿主那份参数文件 —— 抓帧脚本启动时读它当默认值。
 */
window.__ModuleLoader__.load({
  id: 'fish-eye',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useRef, useState } = React;

    const API = '/fish-eye/api';
    const NAMES = {
      scan: '抓取间隔', th: '运动捕捉', bgMove: '背景门槛',
      minGap: '最小间隔', fastMinGap: '快剪间隔', fastScan: '快剪扫描',
      forceGap: '兜底间隔', maxGrids: '每批张数',
      fastHold: '快剪持续', cutSpike: '切镜判据', hamSame: '同图容忍',
      strongGap: '切镜冷却', maxSkip: '空档上限', hardMin: '空档最小间隔',
    };
    // 分组：先调节奏（她看得多密），再调判据（什么算变化），最后是去重和兜底。
    // 以前是一排平铺，谁管谁看不出来；分完组一眼就知道该动哪一块。
    const SECTIONS = [
      { title: '节奏', note: '一秒钟看几次、一张图装多久的画面 —— 直接决定她收到多少格、花多少 token。', keys: ['scan', 'forceGap', 'maxGrids'] },
      { title: '什么算「变化」', note: '这两个数决定哪一帧值得留。比的是画面**上半幅**，底部烧进去的字幕不参与。', keys: ['th', 'bgMove'] },
      { title: '快剪', note: '出现切镜或大变化时临时加密：先触发，再保持一小段，然后自动退回慢档。', keys: ['fastHold', 'fastScan', 'fastMinGap', 'minGap'] },
      { title: '去重与兜底', note: '删重复、留空档、别连拍 —— 调这几个数就是在「不漏」和「别重复」之间找平衡。', keys: ['cutSpike', 'strongGap', 'hamSame', 'maxSkip', 'hardMin'] },
    ];

    // 只用宿主的主题 token，不写死颜色 —— 换主题、切明暗都跟着走。
    const BORDER = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.25))';
    const card = (extra) => ({ border: BORDER, borderRadius: '10px', padding: '12px 13px', ...extra });

    function format(key, value) {
      const number = Number(value);
      if (key === 'scan' || key === 'fastScan' || key === 'fastHold' || key === 'strongGap' || key === 'hardMin') {
        if (key === 'fastScan') return `${number.toFixed(1)} 秒 · 最快 ${Math.round(1 / number)} 帧/秒`;
        if (key === 'fastHold') return number === 0 ? '不加密' : `${number.toFixed(1)} 秒`;
        return `${number.toFixed(1)} 秒`;
      }
      if (key === 'th') return `${number} · ${number <= 12 ? '灵敏' : number <= 28 ? '正常' : '迟钝'}`;
      if (key === 'bgMove') return number === 0 ? '关' : `${number} · ${number <= 3 ? '严（只认真换镜头）' : number <= 8 ? '正常' : '松（暗场景也不漏）'}`;
      if (key === 'minGap' || key === 'fastMinGap') return number === 0 ? '0 · 不设限' : `${number} 秒`;
      if (key === 'forceGap') return `${number} 秒`;
      if (key === 'cutSpike') return `${number.toFixed(1)} 倍`;
      if (key === 'hamSame') return `${number} / 64`;
      return `${number} 张`;
    }

    function FishEyeSettings() {
      const [state, setState] = useState(null);
      const [message, setMessage] = useState('');
      const [error, setError] = useState('');
      const dirty = useRef(false);
      const timer = useRef(null);
      const [rush, setRush] = useState(null);

      useEffect(() => {
        let cancelled = false;
        fetch(`${API}/rush`, { headers: { accept: 'application/json' } })
          .then((r) => r.json())
          .then((b) => { if (!cancelled && b?.ok) setRush(b); })
          .catch(() => {});
        return () => { cancelled = true; };
      }, []);

      useEffect(() => {
        let cancelled = false;
        fetch(`${API}/tuning`, { headers: { accept: 'application/json' } })
          .then(async (response) => ({ ok: response.ok, body: await response.json() }))
          .then(({ ok, body }) => {
            if (cancelled) return;
            if (!ok || !body?.ok) throw new Error(body?.error || '读取失败');
            setState(body);
          })
          .catch((e) => { if (!cancelled) setError(String(e?.message ?? e)); });
        return () => { cancelled = true; };
      }, []);

      useEffect(() => {
        if (!state || !dirty.current) return undefined;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(async () => {
          try {
            const response = await fetch(`${API}/tuning`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ tuning: state.tuning }),
            });
            const body = await response.json();
            if (!response.ok || !body?.ok) throw new Error(body?.error || `HTTP ${response.status}`);
            setMessage('已保存 · 下一批抓帧就按这个走');
            setError('');
          } catch (e) {
            setMessage('');
            setError(`保存失败：${String(e?.message ?? e)}`);
          }
        }, 600);
        return () => { if (timer.current) clearTimeout(timer.current); };
      }, [state]);

      const change = (key, value) => {
        dirty.current = true;
        setState((prev) => (prev ? { ...prev, tuning: { ...prev.tuning, [key]: value } } : prev));
      };

      // 狂暴开关：不和 tuning 一起批量存（那是数字，这是布尔），单独一个接口、点一下立刻生效。
      const toggleRush = async () => {
        const next = !(rush?.armed);
        setMessage(''); setError('');
        try {
          const response = await fetch(`${API}/rush`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ armed: next }),
          });
          const body = await response.json();
          if (!response.ok || !body?.ok) throw new Error(body?.error || `HTTP ${response.status}`);
          setRush(body);
          setMessage(next ? '狂暴模式已开 · 她下一次抓帧按这个走，跑完自动关' : '狂暴模式已关');
        } catch (e) {
          setError(`开关失败：${String(e?.message ?? e)}`);
        }
      };

      if (!state) {
        return h('div', { style: { padding: '16px 2px', fontSize: '13px', opacity: 0.75 } },
          error ? `读不到陪看参数：${error}` : '读取陪看参数…');
      }

      const row = (key) => {
        const range = state.range?.[key] ?? [0, 100];
        // 0.1 步长的几项：秒级 / 倍数（cutSpike）。其余（张数、结构位、阈值）按 1 走。
        const TENTH = new Set(['scan', 'minGap', 'fastMinGap', 'fastScan', 'fastHold', 'strongGap', 'hardMin', 'cutSpike']);
        const step = TENTH.has(key) ? 0.1 : 1;
        return h('div', { key, style: card({ marginTop: '10px' }) },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px' } },
            h('span', { style: { fontWeight: 500 } }, NAMES[key] || key),
            h('span', { style: { fontSize: '12px', opacity: 0.8 } }, format(key, state.tuning[key]))),
          h('input', {
            type: 'range',
            min: range[0], max: range[1], step,
            value: state.tuning[key],
            'aria-label': NAMES[key] || key,
            style: { width: '100%', marginTop: '6px' },
            onChange: (e) => change(key, Number(e.target.value)),
          }),
          h('div', { style: { fontSize: '11.5px', lineHeight: 1.55, opacity: 0.6, marginTop: '2px' } },
            state.labels?.[key] ?? ''));
      };

      return h('div', { style: { maxWidth: '720px', padding: '4px 2px' } },
        h('div', { style: { ...card(), marginBottom: '12px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
            h('span', { style: { fontWeight: 600 } }, '狂暴模式'),
            h('button', {
              type: 'button',
              style: {
                padding: '6px 12px', borderRadius: '8px', border: BORDER,
                background: rush?.armed ? 'rgba(255,120,80,.18)' : 'transparent',
                color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: '12.5px',
              },
              onClick: toggleRush,
            }, rush?.armed ? '已开 · 点一下关掉' : '开一次（播完自动关）'),
            h('span', { style: { fontSize: '12px', opacity: 0.7 } },
              rush?.armed ? '下一次抓帧就按狂暴走' : '关着')),
          h('div', { style: { fontSize: '11.5px', lineHeight: 1.6, opacity: 0.6, marginTop: '6px' } },
            '把四道闸门一起放开、改成页面内连续取、格子缩到 540p：同样一段片子多抓好几倍画面，token 也跟着涨。',
            '开完只对**下一次**抓帧生效，跑完自动关，不会留在开着。播放器左侧面板那个按钮和这里是同一个开关。'),
          rush?.lastAt
            ? h('div', { style: { fontSize: '11px', opacity: 0.5, marginTop: '4px' } },
              `上次跑完：${new Date(rush.lastAt).toLocaleString()}${rush.note ? ` · ${rush.note}` : ''}`)
            : null),
        h('div', { style: card() },
          h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '陪看参数'),
          h('div', { style: { fontSize: '12px', lineHeight: 1.65, opacity: 0.75 } },
            '她看视频时抓帧的节奏和判据。拖动就存，下一批抓帧立刻按新值走 —— 不用等她正在看片，也不用重启。',
            '播放器左侧那块面板和这里是同一份（那边只放了最常动的四个，两边改的是同一个文件）。'),
          h('div', { style: { fontSize: '11.5px', opacity: 0.55, marginTop: '4px', wordBreak: 'break-all' } },
            `文件：${state.file || '—'}`)),
        SECTIONS.map((section) => h('div', { key: section.title, style: { marginTop: '18px' } },
          h('div', { style: { fontWeight: 600, fontSize: '13px' } }, section.title),
          h('div', { style: { fontSize: '11.5px', lineHeight: 1.6, opacity: 0.6, marginTop: '2px' } }, section.note),
          section.keys.map(row))),
        h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginTop: '12px' } },
          h('button', {
            type: 'button',
            style: {
              padding: '6px 12px', borderRadius: '8px', border: BORDER,
              background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: '12.5px',
            },
            onClick: () => {
              dirty.current = true;
              setState((prev) => (prev ? { ...prev, tuning: { ...prev.defaults } } : prev));
            },
          }, '恢复默认'),
          message ? h('span', { style: { fontSize: '12px', opacity: 0.7 } }, message) : null,
          error ? h('span', { style: { fontSize: '12px', opacity: 0.85 } }, error) : null));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'fish-eye',
            order: 8,
            label: () => '陪看',
          }, FishEyeSettings)),
          'fish-eye: settings section',
        );
      },
    };
  },
});
