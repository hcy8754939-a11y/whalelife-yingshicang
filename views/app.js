(() => {
  const BASE = '/plugins/yingshicang';
  const $ = (id) => document.getElementById(id);
  const api = (p) => BASE + p;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (sec) => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = (n) => (n < 10 ? '0' + n : '' + n);
    return h > 0 ? h + ':' + p(m) + ':' + p(ss) : p(m) + ':' + p(ss);
  };
  const proxy = (u) => api('/api/proxy?url=' + encodeURIComponent(u));

  const video = $('video'), dmLayer = $('dmLayer'), aiBand = $('aiBand'), aiLanes = $('aiLanes'), aiGrip = $('aiGrip'), playerWrap = $('playerWrap');
  const viewSearch = $('viewSearch'), viewPlay = $('viewPlay'), q = $('q'), cards = $('cards'), searchHint = $('searchHint');
  const pTitle = $('pTitle'), pSite = $('pSite'), selFrom = $('selFrom'), eps = $('eps'), desc = $('desc');
  const cbWatch = $('cbWatch'), cbComment = $('cbComment'), cbLearn = $('cbLearn'), selModel = $('selModel');
  const inpLat = $('inpLat'), inpEvery = $('inpEvery'), rngTop = $('rngTop'), topVal = $('topVal'), inpFs = $('inpFs'), cbRand = $('cbRand');
  const aiProg = $('aiProg'), aiLog = $('aiLog'), learnedNum = $('learnedNum'), learnedList = $('learnedList'), srcInfo = $('srcInfo');
  const qLow = $('qLow'), q1080 = $('q1080'), q2k = $('q2k'), q4k = $('q4k'), cbSpeed = $('cbSpeed'), inpProbe = $('inpProbe'), cbAd = $('cbAd'), inpIdle = $('inpIdle');
  const inpDir = $('inpDir'), btnDir = $('btnDir'), dirNow = $('dirNow');
  const ckBaidu = $('ckBaidu'), ckBaiduC = $('ckBaiduC'), ckAliyun = $('ckAliyun'), ckAliyunC = $('ckAliyunC'), ckQuark = $('ckQuark'), ckQuarkC = $('ckQuarkC');
  const btnDrvSave = $('btnDrvSave'), btnDrvCheck = $('btnDrvCheck'), drvMsg = $('drvMsg');

  let toastTimer = 0;
  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.style.borderColor = err ? 'var(--danger)' : 'var(--line)'; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }
  async function fetchJson(url) { const r = await fetch(url, { cache: 'no-store' }); return await r.json(); }
  async function postJson(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    return await r.json();
  }

  const S = {
    cfg: null, models: [], currentModel: '', lead: 8, learnedCount: 0,
    detail: null, groups: [], gi: 0, ei: 0, hls: null, learnAsked: new Set(),
    ai: { running: false, lastReqAt: 0, queue: [], history: [] }, drag: null,
    personaName: 'AI', cacheDir: '', adRanges: [], adDone: {},
  };

  function logAI(html, cls) {
    const d = document.createElement('div'); d.className = 'it ' + (cls || ''); d.innerHTML = html;
    aiLog.insertBefore(d, aiLog.firstChild);
    while (aiLog.children.length > 80) aiLog.removeChild(aiLog.lastChild);
  }
  /* 页面内任何脚本报错都显示在 AI 日志面板，方便排查（不再静默失败） */
  window.addEventListener('error', (e) => {
    try { logAI('❌ ' + esc(e.message || '脚本错误') + ' <span class="tm">' + esc(String(e.filename || '').split('/').pop() + ':' + (e.lineno || 0)) + '</span>', 'err'); } catch (x) {}
  });
  window.addEventListener('unhandledrejection', (e) => {
    try { logAI('❌ ' + esc((e.reason && (e.reason.stack || e.reason.message || e.reason)) || 'Promise 错误'), 'err'); } catch (x) {}
  });

  /* ── 状态 & 设置面板 ── */
  function applyState(st) {
    if (!st || !st.ok) return;
    S.cfg = st.config; S.models = st.models || []; S.currentModel = st.currentModel || '';
    S.lead = Number(st.currentLatency ?? st.config.aiLatencySec ?? 8);
    S.learnedCount = st.learnedCount || 0; learnedNum.textContent = S.learnedCount;
    cbWatch.checked = !!S.cfg.aiWatch; cbComment.checked = !!S.cfg.aiComment; cbLearn.checked = !!S.cfg.aiLearn; cbRand.checked = !!S.cfg.danmakuLaneRandom;
    selModel.innerHTML = '';
    for (const m of S.models) {
      const o = document.createElement('option'); o.value = m.id; o.textContent = m.name + '（延迟 ' + m.latency + 's）'; selModel.appendChild(o);
    }
    selModel.value = S.cfg.aiModel || S.currentModel || (S.models[0] && S.models[0].id) || '';
    inpLat.value = S.lead; inpEvery.value = S.cfg.commentEverySec; inpFs.value = S.cfg.danmakuFontSize;
    rngTop.value = S.cfg.danmakuTop; topVal.textContent = S.cfg.danmakuTop + '%';
    aiBand.style.top = S.cfg.danmakuTop + '%';
    if (st.personaName) S.personaName = st.personaName;
    if (st.cacheDir) S.cacheDir = st.cacheDir;
    // 新设置项回填
    const q = S.cfg.qualities || {};
    qLow.checked = q.low !== false; q1080.checked = q.hd1080 !== false; q2k.checked = q.k2 !== false; q4k.checked = q.k4 !== false;
    cbSpeed.checked = !!S.cfg.speedProbe; inpProbe.value = S.cfg.speedProbeCount ?? 8; cbAd.checked = S.cfg.adSkip !== false;
    inpIdle.value = S.cfg.idleSleepMin ?? 30; inpDir.value = S.cfg.storageDir || '';
    dirNow.textContent = '→ ' + (st.cacheDir || S.cacheDir || '') + (st.sleeping ? '（休眠中）' : '');
    dirNow.title = '当前缓存目录：' + (st.cacheDir || S.cacheDir || '');
    const dr = S.cfg.drives || {};
    ckBaidu.checked = !!(dr.baidu && dr.baidu.enabled); ckBaiduC.value = (dr.baidu && dr.baidu.cookie) || '';
    ckAliyun.checked = !!(dr.aliyun && dr.aliyun.enabled); ckAliyunC.value = (dr.aliyun && dr.aliyun.cookie) || '';
    ckQuark.checked = !!(dr.quark && dr.quark.enabled); ckQuarkC.value = (dr.quark && dr.quark.cookie) || '';
  }
  async function saveConfig(patch) {
    try { const st = await postJson(api('/api/config'), patch); applyState(st); }
    catch (e) { toast('保存失败：' + e.message, true); }
  }
  cbWatch.addEventListener('change', () => { saveConfig({ aiWatch: cbWatch.checked }); if (cbWatch.checked) ensureLearn(); });
  cbComment.addEventListener('change', () => saveConfig({ aiComment: cbComment.checked }));
  cbLearn.addEventListener('change', () => { saveConfig({ aiLearn: cbLearn.checked }); if (cbLearn.checked) ensureLearn(); });
  cbRand.addEventListener('change', () => saveConfig({ danmakuLaneRandom: cbRand.checked }));
  selModel.addEventListener('change', async () => { await saveConfig({ aiModel: selModel.value }); if (S.cfg && S.cfg.aiWatch) ensureLearn(); });
  inpLat.addEventListener('change', () => {
    const v = Math.min(120, Math.max(0, Number(inpLat.value) || 0));
    const ml = Object.assign({}, (S.cfg && S.cfg.modelLatency) || {});
    const id = selModel.value || S.currentModel; if (id) ml[id] = v;
    saveConfig({ aiLatencySec: v, modelLatency: ml });
  });
  inpEvery.addEventListener('change', () => saveConfig({ commentEverySec: Math.min(120, Math.max(4, Number(inpEvery.value) || 12)) }));
  inpFs.addEventListener('change', () => saveConfig({ danmakuFontSize: Math.min(56, Math.max(14, Number(inpFs.value) || 26)) }));
  rngTop.addEventListener('input', () => { aiBand.style.top = rngTop.value + '%'; topVal.textContent = rngTop.value + '%'; });
  rngTop.addEventListener('change', () => saveConfig({ danmakuTop: Number(rngTop.value) }));

  /* ── 画质筛选 / 缓存测速 / 广告跳过 / 闲置休眠 / 缓存目录 / 网盘 cookies ── */
  const qualityPatch = () => ({ qualities: { low: qLow.checked, hd1080: q1080.checked, k2: q2k.checked, k4: q4k.checked } });
  const saveQuality = async () => { await saveConfig(qualityPatch()); if (q.value.trim()) doSearch(); };
  qLow.addEventListener('change', saveQuality); q1080.addEventListener('change', saveQuality); q2k.addEventListener('change', saveQuality); q4k.addEventListener('change', saveQuality);
  cbSpeed.addEventListener('change', () => saveConfig({ speedProbe: cbSpeed.checked }));
  inpProbe.addEventListener('change', () => saveConfig({ speedProbeCount: Math.max(0, Math.min(24, Number(inpProbe.value) || 0)) }));
  cbAd.addEventListener('change', () => saveConfig({ adSkip: cbAd.checked }));
  inpIdle.addEventListener('change', () => saveConfig({ idleSleepMin: Math.max(0, Math.min(1440, Number(inpIdle.value) || 0)) }));

  /* ── 系统休眠开关（宿主「插件休眠」）：打开=允许空闲休眠，关闭=保持常驻 ── */
  const cbSysHib = $('cbSysHib'), sysHibNote = $('sysHibNote');
  const HIB_ID = 'yingshicang';
  let hibBusy = false;
  async function fetchHostHib() {
    const r = await fetch('/api/plugin-hibernation', { cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  function renderSysHib(hib) {
    if (!hib || !Array.isArray(hib.alwaysOn)) throw new Error('宿主未返回休眠设置');
    const me = (hib.plugins || []).find((p) => p && p.id === HIB_ID) || null;
    const alwaysOn = hib.alwaysOn.includes(HIB_ID);
    cbSysHib.checked = !alwaysOn; // 勾选 = 允许休眠（不在常驻名单里）
    let note = '';
    if (me && me.eligible === false) note = '宿主判定暂不可休眠：' + (me.reason || '未知原因');
    else if (!hib.enabled) note = '宿主「插件休眠」总开关未开：控制台 → 插件管理 → 插件休眠';
    else if (alwaysOn) note = '当前：保持常驻，不休眠';
    else {
      const idle = me && me.idleSeconds != null ? me.idleSeconds + ' 秒' : ((me && me.idleMinutes) || hib.idleMinutes) + ' 分钟';
      note = '当前：空闲 ' + idle + ' 后自动休眠' + (me && me.state === 'sleeping' ? '（现在正在休眠）' : '');
    }
    sysHibNote.textContent = note;
  }
  async function loadSysHib() {
    try { renderSysHib(await fetchHostHib()); }
    catch (e) {
      cbSysHib.checked = false; cbSysHib.disabled = true;
      sysHibNote.textContent = '当前宿主不提供插件休眠设置（' + e.message + '）';
    }
  }
  cbSysHib.addEventListener('change', async () => {
    if (hibBusy) return; hibBusy = true; cbSysHib.disabled = true;
    const allow = cbSysHib.checked;
    try {
      let done = false;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        const hib = await fetchHostHib();
        let alwaysOn = Array.isArray(hib.alwaysOn) ? hib.alwaysOn.slice() : [];
        if (allow) alwaysOn = alwaysOn.filter((x) => x !== HIB_ID);
        else if (!alwaysOn.includes(HIB_ID)) alwaysOn.push(HIB_ID);
        const payload = {
          revision: hib.revision, enabled: hib.enabled, idleMinutes: hib.idleMinutes, alwaysOn,
          ...(hib.idleSeconds != null ? { idleSeconds: hib.idleSeconds } : {}),
          ...(hib.idleMinutesByPlugin ? { idleMinutesByPlugin: hib.idleMinutesByPlugin } : {}),
          ...(hib.idleSecondsByPlugin ? { idleSecondsByPlugin: hib.idleSecondsByPlugin } : {}),
        };
        const r = await fetch('/api/plugin-hibernation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        const j = await r.json().catch(() => ({}));
        if (r.status === 409 && attempt === 0) continue; // 设置刚被别处改过：取最新 revision 再试一次
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
        renderSysHib(j); done = true;
      }
      toast(allow ? '已允许系统空闲休眠（需宿主「插件休眠」总开关已打开）' : '已设为保持常驻，不会休眠');
    } catch (e) {
      toast('保存系统休眠设置失败：' + e.message, true);
      try { renderSysHib(await fetchHostHib()); } catch (e2) { cbSysHib.checked = !allow; }
    } finally { hibBusy = false; cbSysHib.disabled = false; }
  });
  btnDir.addEventListener('click', async () => {
    btnDir.disabled = true;
    try {
      const st = await postJson(api('/api/config'), { storageDir: inpDir.value.trim() });
      if (!st || !st.ok) throw new Error((st && st.error) || '保存失败');
      applyState(st);
      toast('缓存目录已保存' + (st.migrated && st.migrated.length ? '，已迁移 ' + st.migrated.join('、') : ''));
      logAI('💾 数据缓存目录：' + esc(st.cacheDir), 'sys');
    } catch (e) { toast('保存失败：' + e.message, true); }
    finally { btnDir.disabled = false; }
  });
  const drivesPayload = () => ({
    drives: {
      baidu: { enabled: ckBaidu.checked, cookie: ckBaiduC.value.trim() },
      aliyun: { enabled: ckAliyun.checked, cookie: ckAliyunC.value.trim() },
      quark: { enabled: ckQuark.checked, cookie: ckQuarkC.value.trim() },
    },
  });
  btnDrvSave.addEventListener('click', async () => { await saveConfig(drivesPayload()); drvMsg.textContent = '网盘设置已保存'; });
  btnDrvCheck.addEventListener('click', async () => {
    btnDrvCheck.disabled = true; drvMsg.textContent = '正在检测…';
    try {
      await saveConfig(drivesPayload());
      const out = [];
      for (const [key, label, ck] of [['baidu', '百度网盘', ckBaidu], ['aliyun', '阿里云盘', ckAliyun], ['quark', '夸克网盘', ckQuark]]) {
        if (!ck.checked) continue;
        const r = await postJson(api('/api/drives/check'), { provider: key });
        out.push(label + '：' + (r.login ? '✅ ' : '⚠️ ') + (r.message || ''));
      }
      drvMsg.textContent = out.length ? out.join('　') : '先勾选要用的网盘';
    } catch (e) { drvMsg.textContent = '检测失败：' + e.message; }
    finally { btnDrvCheck.disabled = false; }
  });

  /* 拖动 AI 弹幕带调整位置 */
  aiGrip.addEventListener('pointerdown', (e) => {
    e.preventDefault(); try { aiGrip.setPointerCapture(e.pointerId); } catch (err) {}
    S.drag = { y: e.clientY, top: S.cfg ? S.cfg.danmakuTop : 10 };
  });
  aiGrip.addEventListener('pointermove', (e) => {
    if (!S.drag) return;
    const h = playerWrap.clientHeight || 360;
    let top = S.drag.top + ((e.clientY - S.drag.y) / h) * 100;
    top = Math.min(90, Math.max(0, Math.round(top)));
    aiBand.style.top = top + '%'; rngTop.value = top; topVal.textContent = top + '%';
    if (S.cfg) S.cfg.danmakuTop = top;
  });
  const endDrag = () => { if (!S.drag) return; S.drag = null; if (S.cfg) saveConfig({ danmakuTop: S.cfg.danmakuTop }); };
  aiGrip.addEventListener('pointerup', endDrag); aiGrip.addEventListener('pointercancel', endDrag);

  /* ── 搜索 ── */
  function showSearch() { viewSearch.style.display = 'block'; viewPlay.classList.remove('on'); $('btnBack').classList.add('hidden'); }
  function showPlay() { viewSearch.style.display = 'none'; viewPlay.classList.add('on'); $('btnBack').classList.remove('hidden'); }
  function renderCards(items) {
    cards.innerHTML = '';
    for (const it of items) {
      const c = document.createElement('div'); c.className = 'card';
      const pic = document.createElement('div'); pic.className = 'pic';
      if (it.pic) pic.style.backgroundImage = 'url("' + proxy(it.pic) + '")';
      const meta = document.createElement('div'); meta.className = 'meta';
      const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = it.name; nm.title = it.name;
      const sub = document.createElement('div'); sub.className = 'sub'; sub.textContent = [it.remarks, it.year, it.type, it.siteName].filter(Boolean).join(' · ');
      const tags = document.createElement('div'); tags.className = 'tags';
      if (it.quality) { const t = document.createElement('span'); t.className = 'tag q' + String(it.qkey || ''); t.textContent = it.quality; tags.appendChild(t); }
      if (it.kbps && it.kbps > 0) { const t = document.createElement('span'); t.className = 'tag spd'; t.textContent = '⚡ ' + (it.kbps >= 1024 ? (it.kbps / 1024).toFixed(1) + 'MB/s' : it.kbps + 'KB/s'); tags.appendChild(t); }
      else if (it.kbps === 0) { const t = document.createElement('span'); t.className = 'tag'; t.textContent = '测速失败'; tags.appendChild(t); }
      meta.appendChild(nm); meta.appendChild(sub); if (tags.children.length) meta.appendChild(tags); c.appendChild(pic); c.appendChild(meta);
      c.addEventListener('click', () => openDetail(it.site, it.id));
      cards.appendChild(c);
    }
  }
  async function doSearch() {
    const wd = q.value.trim(); if (!wd) return;
    searchHint.textContent = '搜索中…（会同时查很多采集站，稍等几秒）'; cards.innerHTML = '';
    try {
      const r = await fetchJson(api('/api/search?wd=' + encodeURIComponent(wd)));
      if (!r.ok) throw new Error(r.error || '搜索失败');
      searchHint.textContent =
        '搜索「' + wd + '」：共 ' + r.items.length + ' 条（查询 ' + r.queried + ' 个站点' +
        (r.total ? '，画质筛选前 ' + r.total + ' 条' : '') + (r.probed ? '，本次测速 ' + r.probed + ' 条' : '') + '）—— 已按缓存速度从快到慢排序';
      renderCards(r.items);
      if (!r.items.length) searchHint.textContent += ' —— 没有结果，换个关键词，或点右上角“刷新线路”';
    } catch (e) { searchHint.textContent = '搜索失败：' + e.message; }
  }
  $('btnSearch').addEventListener('click', doSearch);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('btnBack').addEventListener('click', showSearch);
  $('btnRefresh').addEventListener('click', async () => {
    $('btnRefresh').disabled = true; srcInfo.textContent = '正在刷新线路…';
    try {
      const r = await postJson(api('/api/sources'), {});
      if (r.ok) srcInfo.textContent = '线路 ' + r.lines + ' 条 · 采集站 ' + r.sites.length + ' 个';
      else toast('刷新失败：' + r.error, true);
    } catch (e) { toast('刷新失败：' + e.message, true); }
    finally { $('btnRefresh').disabled = false; }
  });
  /* ── 详情 & 播放 ── */
  function resetAi() { S.ai.queue = []; S.ai.history = []; S.ai.lastReqAt = 0; S.ai.running = false; aiLanes.innerHTML = ''; }
  function renderEpisodes() {
    eps.innerHTML = '';
    const g = S.groups[S.gi]; if (!g) return;
    g.episodes.forEach((ep, i) => {
      const b = document.createElement('button'); b.textContent = ep.name; if (i === S.ei) b.className = 'on';
      b.addEventListener('click', () => playEpisode(S.gi, i)); eps.appendChild(b);
    });
  }
  async function openDetail(site, id) {
    toast('加载影片详情…');
    try {
      const r = await fetchJson(api('/api/detail?site=' + encodeURIComponent(site) + '&id=' + encodeURIComponent(id)));
      if (!r.ok) throw new Error(r.error || '详情失败');
      S.detail = r.detail; S.groups = r.detail.plays || []; S.gi = 0; S.ei = 0;
      pTitle.textContent = S.detail.name + (S.detail.year ? '（' + S.detail.year + '）' : '');
      pSite.textContent = ' · ' + S.detail.siteName + (S.detail.typeName ? ' · ' + S.detail.typeName : '');
      desc.textContent = S.detail.content || '暂无简介';
      selFrom.innerHTML = '';
      S.groups.forEach((g, i) => { const o = document.createElement('option'); o.value = i; o.textContent = g.from + '（' + g.episodes.length + ' 集）'; selFrom.appendChild(o); });
      renderEpisodes(); resetAi(); showPlay();
      if (!S.groups.length) { toast('该影片没有可播放的 m3u8/mp4 线路', true); return; }
      const ep0 = S.groups[0].episodes[0];
      logAI('🎬 打开《' + esc(S.detail.name) + '》，共 ' + S.groups.length + ' 条播放线路' + (ep0 ? '，自动播放「' + esc(ep0.name) + '」，可点下方剧集 / 线路切换' : '（没有可播放的剧集）'), 'sys');
      if (ep0) playEpisode(0, 0);
    } catch (e) { toast('详情失败：' + e.message, true); logAI('❌ 详情失败：' + esc(e.message), 'err'); }
  }
  selFrom.addEventListener('change', () => {
    S.gi = Number(selFrom.value) || 0; S.ei = 0; renderEpisodes();
    const g = S.groups[S.gi]; if (g && g.episodes.length) playEpisode(S.gi, 0);
  });
  $('btnDetail').addEventListener('click', () => desc.classList.toggle('hidden'));

  function showPlayCover() {
    if (document.getElementById('playCover')) return;
    const b = document.createElement('button');
    b.id = 'playCover'; b.textContent = '▶ 点击播放';
    b.style.cssText = 'position:absolute;inset:0;margin:auto;width:170px;height:58px;border-radius:29px;border:0;background:rgba(0,0,0,.72);color:#fff;font-size:20px;font-weight:700;cursor:pointer;z-index:6;';
    b.addEventListener('click', (e) => { e.stopPropagation(); b.remove(); tryPlay(); });
    playerWrap.appendChild(b);
  }
  /** m3u8 片段地址里出现广告特征词的，视为广告片段 */
  function isAdUrl(u) {
    const path = String(u || '').split('?')[0];
    return (
      /(?:^|[\/_.-])(?:ads?|adv|advert(?:isement|ising)?|guanggao|pre[-_]?roll|mid[-_]?roll|sponsor(?:ed)?|promo)(?:[\/_.-]|$)/i.test(path) ||
      /(?:^|[\/_.-])(?:ad|ads)[-_]?(?:seg|segments?|video|part|clip)/i.test(path)
    );
  }
  function tryPlay() {
    const p = video.play();
    if (p && p.catch) p.catch(() => { logAI('ℹ 浏览器拦截了自动播放，点画面中间的「▶ 点击播放」即可开始', 'sys'); showPlayCover(); });
  }
  video.addEventListener('playing', () => { const c = document.getElementById('playCover'); if (c) c.remove(); });
  function playEpisode(gi, ei) {
    try {
      const g = S.groups[gi]; if (!g) return; const ep = g.episodes[ei]; if (!ep) return;
      S.gi = gi; S.ei = ei; selFrom.value = String(gi); renderEpisodes(); resetAi();
      const oldCover = document.getElementById('playCover'); if (oldCover) oldCover.remove();
      const url = ep.url, prox = proxy(url);
      logAI('▶ 播放：' + esc(S.detail ? S.detail.name : '') + ' · ' + esc(ep.name) + '（' + esc(g.from) + '）', 'sys');
      if (S.hls) { try { S.hls.destroy(); } catch (e) {} S.hls = null; }
      video.pause(); video.removeAttribute('src'); video.load();
      if (/m3u8/i.test(url) && window.Hls && Hls.isSupported()) {
        S.hls = new Hls({ maxBufferLength: 30 });
        S.adRanges = []; S.adDone = {};
        S.hls.on(Hls.Events.MANIFEST_PARSED, () => tryPlay());
        S.hls.on(Hls.Events.ERROR, (_e, d) => { if (d && d.fatal) logAI('⚠ 播放出错：' + esc(d.details || d.type || '') + '（可换一条线路试试）', 'err'); });
        // 拿到播放列表后，把地址带广告特征的片段时间段记下来（播放到这些时间段就自动跳过）
        S.hls.on(Hls.Events.LEVEL_LOADED, (_e, d) => {
          try {
            const frags = (d && d.details && d.details.fragments) || [];
            const ranges = [];
            for (const f of frags) {
              let u = String(f.url || '');
              try { u = decodeURIComponent(u); } catch (e) {}
              if (isAdUrl(u)) ranges.push({ s: Number(f.start) || 0, e: (Number(f.start) || 0) + (Number(f.duration) || 0) });
            }
            if (ranges.length) S.adRanges = ranges;
          } catch (e) {}
        });
        S.hls.loadSource(prox); S.hls.attachMedia(video);
      } else {
        if (/m3u8/i.test(url)) logAI('⚠ hls.js 未加载或不被支持，m3u8 无法播放', 'err');
        video.src = prox; tryPlay();
      }
      ensureLearn();
    } catch (e) { logAI('❌ 播放失败：' + esc(e.message), 'err'); toast('播放失败：' + e.message, true); }
  }

  /* ── 投屏到「家」插件的电视 ── */
  const hex32 = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  function isTvItem(it, assets) {
    const a = (assets || []).find((x) => x.id === it.assetId) || { name: '' };
    if (it.device !== undefined) return it.device === 'tv';
    return /电视|(?:^|[^a-z])tv(?:$|[^a-z])|television/i.test(a.name) && !/柜|墙|架|遥控|cabinet|stand|wall|remote/i.test(a.name);
  }
  async function castToHome() {
    const g = S.groups[S.gi]; const ep = g && g.episodes[S.ei];
    if (!S.detail || !ep) { toast('先打开一部片子并选中剧集', true); return; }
    const btn = $('btnCast'); btn.disabled = true;
    try {
      const abs = location.origin + proxy(ep.url);
      const lay = await fetchJson('/plugins/home/furniture');
      if (!lay || !lay.items) throw new Error('没有检测到「家」插件');
      const tv = lay.items.find((it) => isTvItem(it, lay.assets));
      if (!tv) throw new Error('「家」里没找到电视家具（请先在「家」里放一台电视）');
      // 1) 顺手登记进「家」的片单：电视面板能看到片名/剧集，住户陪看也用这些资料
      try {
        await postJson('/plugins/home/media-shelf', { op: 'add', source: abs, title: S.detail.name || '', episode: ep.name || '', intro: (S.detail.content || '').slice(0, 600) });
      } catch (e) {}
      // 2) 电视开机 + 换到这一台（复用已有的开机会话，否则新开）
      const room = await fetchJson('/plugins/home/room-state');
      const session = room && room.tv && room.tv.id === tv.id ? room.tv.session : hex32();
      const ops = [];
      if (!room.tv || room.tv.id !== tv.id) ops.push({ op: hex32(), type: 'tv-open', id: tv.id, session, standby: false });
      ops.push({ op: hex32(), type: 'tv-tune', id: tv.id, session, video: abs });
      const rr = await postJson('/plugins/home/room-state', ops);
      if (rr && rr.error) throw new Error(rr.error);
      logAI('📺 已投到「家」的客厅电视：' + esc(S.detail.name) + ' · ' + esc(ep.name) + '。打开左侧导航里的「家」就能看到电视在播', 'sys');
      toast('已投到家里的电视，打开「家」观看');
    } catch (e) {
      toast('投屏失败：' + e.message, true); logAI('❌ 投屏失败：' + esc(e.message), 'err');
    } finally { btn.disabled = false; }
  }
  $('btnCast').addEventListener('click', castToHome);

  /* ── AI 一起看：学习 + 弹幕 ── */
  async function ensureLearn() {
    if (!S.cfg || !S.cfg.aiWatch || !S.cfg.aiLearn || !S.detail) return;
    const g = S.groups[S.gi]; const ep = g ? g.episodes[S.ei] : null; const epName = ep ? ep.name : '';
    const key = S.detail.site + '|' + S.detail.id + '|' + epName;
    if (S.learnAsked.has(key)) return;
    S.learnAsked.add(key);
    logAI('📖 AI 正在学习《' + esc(S.detail.name) + '》' + esc(epName ? ' · ' + epName : '') + ' …', 'sys');
    try {
      const r = await postJson(api('/api/ai/learn'), { title: S.detail.name, episode: epName, content: S.detail.content, actor: S.detail.actor, director: S.detail.director, typeName: S.detail.typeName, year: S.detail.year, area: S.detail.area });
      if (r.ok) { logAI('📖 学习笔记：' + esc(r.summary), 'sys'); S.learnedCount++; loadLearned(); }
      else logAI('AI 学习失败：' + esc(r.error || ''), 'err');
    } catch (e) { logAI('AI 学习失败：' + esc(e.message), 'err'); }
  }
  async function requestComment() {
    if (S.ai.running || !S.detail || !S.cfg) return;
    S.ai.running = true; const t = video.currentTime; S.ai.lastReqAt = t;
    const g = S.groups[S.gi]; const ep = g ? g.episodes[S.ei] : null;
    try {
      const r = await postJson(api('/api/ai/comment'), { title: S.detail.name, episode: ep ? ep.name : '', content: S.detail.content, humanTime: Math.round(t * 10) / 10, history: S.ai.history.slice(-6), personaName: S.personaName || '' });
      if (!r.ok) throw new Error(r.error || 'AI 没回复');
      S.ai.history.push(r.text); if (S.ai.history.length > 10) S.ai.history.shift();
      S.ai.queue.push({ text: r.text, dueTime: r.dueTime, model: r.modelName });
      S.ai.queue.sort((a, b) => a.dueTime - b.dueTime);
      const meta = 'AI进度 ' + fmtTime(r.dueTime) + ' · 生成耗时 ' + (r.llmMs / 1000).toFixed(1) + 's';
      logAI('💬 「' + esc(r.text) + '」<span class="tm">' + esc(meta) + '</span>');
    } catch (e) { logAI('AI 弹幕失败：' + esc(e.message), 'err'); }
    finally { S.ai.running = false; }
  }
  function shoot(item) {
    const rect = dmLayer.getBoundingClientRect(); const W = rect.width || 640;
    const fs = (S.cfg && S.cfg.danmakuFontSize) || 26;
    const lanes = S.cfg && S.cfg.danmakuLaneRandom ? 3 : 1; const lane = Math.floor(Math.random() * lanes);
    const el = document.createElement('div'); el.className = 'dm'; el.style.fontSize = fs + 'px'; el.style.top = (lane * (fs + 10)) + 'px';
    const tag = document.createElement('b'); tag.textContent = S.personaName || 'AI'; el.appendChild(tag); el.appendChild(document.createTextNode(item.text));
    aiLanes.appendChild(el);
    const ew = el.offsetWidth || 180;
    const anim = el.animate([{ transform: 'translateX(' + W + 'px)' }, { transform: 'translateX(' + (-ew) + 'px)' }], { duration: 9000, easing: 'linear' });
    anim.onfinish = () => { try { el.remove(); } catch (e) {} };
  }
  video.addEventListener('seeking', () => { S.ai.queue = S.ai.queue.filter((x) => x.dueTime > video.currentTime + 0.3); });

  setInterval(() => {
    const t = video.currentTime || 0;
    // 广告自动跳过
    if (S.cfg && S.cfg.adSkip !== false && S.adRanges.length && !video.paused && !video.seeking) {
      for (const r of S.adRanges) {
        if (r.e > r.s && t >= r.s - 0.25 && t < r.e - 0.15) {
          video.currentTime = r.e + 0.05;
          if (!S.adDone[r.s]) { S.adDone[r.s] = 1; logAI('⏩ 已自动跳过广告片段（约 ' + Math.max(1, Math.round(r.e - r.s)) + ' 秒）', 'sys'); }
          break;
        }
      }
    }
    while (S.ai.queue.length && S.ai.queue[0].dueTime <= t + 0.05) shoot(S.ai.queue.shift());
    if (S.detail) {
      const on = S.cfg && S.cfg.aiWatch;
      aiProg.innerHTML = 'AI 观看进度：<b>' + fmtTime(t + S.lead) + '</b> ｜ 观众：' + fmtTime(t) + ' ｜ 领先 <b>' + S.lead + 's</b>' + (on ? '' : ' ｜ <span class="muted">（「让 AI 一起看」未开启）</span>');
    }
    if (S.cfg && S.cfg.aiWatch && S.cfg.aiComment && S.detail && !video.paused && !video.ended && video.readyState >= 2) {
      if (!S.ai.running && t - S.ai.lastReqAt >= S.cfg.commentEverySec) requestComment();
    }
  }, 400);

  async function loadLearned() {
    try {
      const r = await fetchJson(api('/api/learned')); if (!r.ok) return;
      const items = r.items || [];
      learnedNum.textContent = items.length;
      learnedList.innerHTML = '';
      for (const x of items.slice(0, 30)) {
        const p = document.createElement('p'); p.textContent = '《' + x.title + '》' + (x.episode ? ' · ' + x.episode : '') + ' —— ' + x.summary;
        learnedList.appendChild(p);
      }
    } catch (e) { /* ignore */ }
  }
  $('dLearned').addEventListener('toggle', () => { if ($('dLearned').open) loadLearned(); });

  (async function init() {
    try { const st = await fetchJson(api('/api/state')); applyState(st); }
    catch (e) { toast('加载状态失败：' + e.message, true); }
    // 当前使用的 AI 人格名（弹幕前缀显示人格名，如「鲸鲸」）
    try {
      const mc = await fetchJson('/api/model-config');
      const list = (mc && mc.personas) || [];
      const cur = list.find((x) => x.id === mc.activePersona) || list[0];
      if (cur && cur.name) S.personaName = cur.name;
    } catch (e) { /* 用后端给的默认名 */ }
    try {
      const r = await fetchJson(api('/api/sources'));
      if (r.ok) srcInfo.textContent = '线路 ' + r.lines + ' 条 · 采集站 ' + r.sites.length + ' 个';
    } catch (e) {}
    loadLearned();
    loadSysHib();
  })();
})();
