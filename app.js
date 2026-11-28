/**
 * 保存画面（GitHub Pages 上で動く）
 *
 * このページは、Apps Script の配布ページ（学校内限定）の「保存画面を開く」ボタンから開かれる。
 * ファイルの中身は、開いた元のタブ（window.opener）に postMessage で依頼し、
 * Apps Script が先生の権限で読んだデータを受け取って、選んだフォルダに保存する。
 */
(function () {
  'use strict';

  const CFG = Object.assign({ CONCURRENCY: 2, CHUNK_MB: 8, MAX_RETRY: 8 }, window.APP_CONFIG || {});
  const CHUNK = Math.min(10, Math.max(1, Number(CFG.CHUNK_MB) || 8)) * 1024 * 1024;
  const REQUEST_TIMEOUT = 6 * 60 * 1000 + 30000; // Apps Script の最大実行時間＋余裕
  const PERMANENT = '［配布エラー］';

  const $ = (id) => document.getElementById(id);
  const S = {
    distId: null, manifest: null, rootDir: null, dirCache: new Map(),
    entries: [], running: false, wakeLock: null, bytesDone: 0, bridgeLost: false,
  };

  /* ============ 画面 ============ */

  const show = (id) => $(id).classList.remove('hidden');
  const hide = (id) => $(id).classList.add('hidden');
  function fatal(msg) {
    hide('loading'); hide('ready');
    $('fatal').textContent = msg; show('fatal');
  }
  function fmtSize(n) {
    if (n == null) return '';
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i ? n.toFixed(1) : String(n)) + ' ' + u[i];
  }

  /* ============ パス規則（Apps Script 側と同一） ============ */

  function sanitizeSeg(s) {
    let t = String(s == null ? '' : s).normalize('NFC');
    t = t.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').trim().replace(/[\s.]+$/, '');
    if (!t || t === '.' || t === '..') t = '_';
    if (t.length > 80) {
      const m = t.match(/(\.[A-Za-z0-9]{1,8})$/); const ext = m ? m[1] : '';
      t = t.slice(0, 80 - ext.length) + ext;
    }
    return t;
  }
  const splitPath = (p) => String(p || '').split('/').map((x) => x.trim()).filter(Boolean).map(sanitizeSeg);

  /* ============ 元のタブとの通信 ============ */

  class DlError extends Error {
    constructor(msg, opt) { super(msg); Object.assign(this, { retryable: false, bridge: false }, opt || {}); }
  }

  let seq = 0;
  const pending = new Map();
  let bridgeOrigin = '*';

  function bridgeAlive() { return !!window.opener && !window.opener.closed; }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.opener) return;
    let host = '';
    try { host = new URL(ev.origin).hostname; } catch (_) { return; }
    if (!/\.googleusercontent\.com$/.test(host)) return;
    const m = ev.data || {};
    const p = pending.get(m.reqId);
    if (!p) return;
    pending.delete(m.reqId);
    clearTimeout(p.timer);
    bridgeOrigin = ev.origin;
    if (m.ok) p.resolve(m.data);
    else {
      const msg = String(m.error || 'エラー');
      p.reject(msg.indexOf(PERMANENT) >= 0
        ? new DlError(msg.replace(PERMANENT, ''))
        : new DlError('混み合っています（' + msg.slice(0, 80) + '）', { retryable: true }));
    }
  });

  function call(type, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!bridgeAlive()) {
        S.bridgeLost = true;
        return reject(new DlError('最初に開いたタブ（配布ページ）が閉じられました。', { bridge: true }));
      }
      const reqId = ++seq;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new DlError('応答がありません。', { retryable: true }));
      }, timeoutMs || REQUEST_TIMEOUT);
      pending.set(reqId, { resolve, reject, timer });
      try {
        window.opener.postMessage(Object.assign({ type, reqId }, payload || {}), bridgeOrigin);
      } catch (e) {
        clearTimeout(timer); pending.delete(reqId);
        reject(new DlError('配布ページと通信できません。', { bridge: true }));
      }
    });
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function backoff(attempt) {
    // 2s, 4s, 8s … 最大60s ＋ ばらつき（大勢が同時に再試行しないように）
    return sleep(Math.min(60000, 2000 * Math.pow(2, attempt)) * (0.5 + Math.random()));
  }

  async function callWithRetry(type, payload, timeoutMs) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call(type, payload, timeoutMs);
      } catch (e) {
        if (!(e instanceof DlError) || !e.retryable || attempt >= CFG.MAX_RETRY) throw e;
        await backoff(attempt);
      }
    }
  }

  function notifyOpener(text, finished, failed) {
    call('progress', { text, finished: !!finished, failed: !!failed }, 10000).catch(() => {});
  }

  function b64ToBytes(b64) {
    const bin = atob(b64 || '');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* ============ 起動 ============ */

  async function init() {
    const id = new URLSearchParams(location.search).get('m');
    if (!id || !/^[a-f0-9]{32}$/.test(id)) {
      return fatal('リンクが正しくありません。先生から配られたリンクを開き直してください。');
    }
    if (!window.opener) {
      return fatal('このページは単独では使えません。先生から配られたリンクを開き、「保存画面を開く」ボタンから開いてください。');
    }
    if (!('showDirectoryPicker' in window) || !window.isSecureContext) {
      return fatal('このブラウザはフォルダへの保存に対応していません。Chromebook の Google Chrome で開いてください。');
    }
    S.distId = id;
    let m;
    try {
      await call('hello', {}, 20000);
      m = await callWithRetry('manifest', {}, 120000);
    } catch (e) {
      return fatal('配布情報を読み込めませんでした：' + e.message + ' 配布リンクを開き直してください。');
    }
    if (!m || !Array.isArray(m.files)) return fatal('配布情報の形式が正しくありません。');
    m.files = m.files.filter((f) => f && typeof f.id === 'string' && splitPath(f.path).length);
    S.manifest = m;

    document.title = m.name + ' — 保存画面';
    $('title').textContent = m.name;
    $('distName').textContent = m.name;
    let cnt = m.files.length + ' 件';
    if (m.totalSize) cnt += '（約 ' + fmtSize(m.totalSize) + (m.unknownSizeCount ? ' ＋ 変換ファイル ' + m.unknownSizeCount + ' 件' : '') + '）';
    $('fileCount').textContent = cnt;
    $('rootName').textContent = '選んだフォルダ › ' + sanitizeSeg(m.rootName || m.name);
    S.entries = m.files.map((f) => ({ f, status: 'wait', error: '', bytes: 0 }));
    renderFileList();
    hide('loading'); show('ready');
    $('btnStart').onclick = pickAndStart;
  }

  /* ============ 保存先の選択 ============ */

  async function pickAndStart() {
    $('pickMsg').textContent = '';
    let base;
    try {
      base = await window.showDirectoryPicker({ id: 'drive-bulk-dl', mode: 'readwrite', startIn: 'downloads' });
    } catch (e) {
      if (e.name === 'AbortError') return;
      $('pickMsg').textContent = e.name === 'SecurityError' || e.name === 'NotAllowedError'
        ? 'この端末ではフォルダへの保存が許可されていません。先生に連絡してください。'
        : 'フォルダを選べませんでした：' + e.message;
      return;
    }
    let perm = await base.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') perm = await base.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      $('pickMsg').textContent = '保存の許可がされなかったため、中止しました。もう一度ボタンを押して「許可」を選んでください。';
      return;
    }
    try {
      S.rootDir = await base.getDirectoryHandle(sanitizeSeg(S.manifest.rootName || S.manifest.name), { create: true });
    } catch (e) {
      $('pickMsg').textContent = 'フォルダを作成できませんでした：' + friendlyFsError(e);
      return;
    }
    S.dirCache = new Map();
    S.entries.forEach((e) => { e.status = 'wait'; e.error = ''; e.bytes = 0; });
    S.bytesDone = 0;
    hide('ready'); show('progress');
    await runEntries(S.entries);
  }

  /* ============ ダウンロード本体 ============ */

  function getDir(segs) {
    const key = segs.join('/');
    if (!S.dirCache.has(key)) {
      const p = (async () => {
        if (!segs.length) return S.rootDir;
        const parent = await getDir(segs.slice(0, -1));
        return parent.getDirectoryHandle(segs[segs.length - 1], { create: true });
      })();
      p.catch(() => S.dirCache.delete(key));
      S.dirCache.set(key, p);
    }
    return S.dirCache.get(key);
  }

  function friendlyFsError(e) {
    if (!e) return '不明なエラー';
    if (e.name === 'QuotaExceededError') return '端末の空き容量が足りません。不要なファイルを削除してから「もう一度」を押してください。';
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return '保存の許可がありません。もう一度保存先を選んでください。';
    if (e.name === 'TypeMismatchError') return '同じ名前のフォルダがあるため保存できません。';
    if (e.name === 'NoModificationAllowedError' || e.name === 'InvalidStateError') return 'ファイルが他のアプリで使用中のため保存できません。閉じてから「もう一度」を押してください。';
    return e.message || String(e);
  }

  async function processEntry(entry) {
    const f = entry.f;
    const segs = splitPath(f.path);
    const name = segs.pop();
    entry.status = 'run'; updateEntry(entry);

    let dir;
    try { dir = await getDir(segs); } catch (e) { throw new DlError(friendlyFsError(e)); }

    // 保存済みで最新ならスキップ（途中再開・再実行用）
    let existed = false;
    try {
      const cur = await (await dir.getFileHandle(name)).getFile();
      existed = true;
      const modified = Date.parse(f.modified) || 0;
      if (cur.size > 0 && (f.size == null || cur.size === f.size) && cur.lastModified >= modified) {
        entry.status = 'skip'; addBytes(f.size || 0);
        return;
      }
    } catch (e) {
      if (e.name !== 'NotFoundError') throw new DlError(friendlyFsError(e));
    }

    let writable;
    try {
      const handle = await dir.getFileHandle(name, { create: true });
      writable = await handle.createWritable(); // 一時ファイルに書き、close() で確定
    } catch (e) {
      throw new DlError(friendlyFsError(e));
    }

    let written = 0;
    try {
      if (f.exp) {
        const r = await callWithRetry('read', { fileId: f.id, start: 0, length: CHUNK });
        const bytes = b64ToBytes(r.b64);
        await writable.write(bytes);
        written = bytes.length; addBytes(0);
      } else {
        while (written < f.size) {
          const r = await callWithRetry('read', { fileId: f.id, start: written, length: CHUNK });
          const bytes = b64ToBytes(r.b64);
          if (!bytes.length) throw new DlError('データを受け取れませんでした。');
          await writable.write(bytes);
          written += bytes.length; entry.bytes = written; addBytes(bytes.length);
        }
        if (written !== f.size) throw new DlError('ファイルが最後まで受信できませんでした。');
      }
      await writable.close();
    } catch (e) {
      addBytes(-entry.bytes); entry.bytes = 0;
      try { await writable.abort(); } catch (_) {}
      if (!existed) { try { await dir.removeEntry(name); } catch (_) {} }
      if (e instanceof DlError) throw e;
      throw new DlError(friendlyFsError(e));
    }
    entry.status = 'done';
  }

  async function runEntries(list) {
    S.running = true;
    $('progress').classList.remove('done');
    $('progTitle').textContent = 'ダウンロード中…（このタブも最初のタブも閉じないでください）';
    hide('doneBox'); hide('btnRetry'); hide('btnAgain');
    await acquireWakeLock();
    updateProgress();

    let next = 0;
    const worker = async () => {
      while (next < list.length && !S.bridgeLost) {
        const entry = list[next++];
        try {
          await processEntry(entry);
        } catch (e) {
          entry.status = 'err';
          entry.error = e instanceof DlError ? e.message : friendlyFsError(e);
          if (e && e.bridge) S.bridgeLost = true;
        }
        updateEntry(entry); updateProgress();
      }
    };
    const n = Math.max(1, Math.min(Number(CFG.CONCURRENCY) || 2, list.length));
    await Promise.all(Array.from({ length: n }, worker));

    // 通信が切れた場合、未処理のものも失敗扱いにする
    if (S.bridgeLost) {
      S.entries.forEach((e) => {
        if (e.status === 'wait' || e.status === 'run') { e.status = 'err'; e.error = '最初のタブが閉じられたため中断しました。'; updateEntry(e); }
      });
    }
    S.running = false;
    releaseWakeLock();
    finish();
  }

  function finish() {
    const all = S.entries;
    const failed = all.filter((e) => e.status === 'err');
    const done = all.filter((e) => e.status === 'done').length;
    const skip = all.filter((e) => e.status === 'skip').length;
    const root = sanitizeSeg(S.manifest.rootName || S.manifest.name);
    updateProgress();
    show('doneBox');
    if (!failed.length) {
      $('progress').classList.add('done');
      $('progTitle').textContent = '保存が完了しました';
      $('doneText').textContent = `${all.length} 件すべて保存しました（新しく保存 ${done} 件` +
        (skip ? `・保存済みのため省略 ${skip} 件` : '') + `）。「ファイル」アプリで「${root}」フォルダを開いてください。インターネットがなくても見られます。2つのタブは閉じて大丈夫です。`;
      hide('errBox'); show('btnAgain');
      notifyOpener('✅ 保存が完了しました。このタブは閉じて大丈夫です。', true, false);
    } else if (S.bridgeLost) {
      $('progTitle').textContent = '保存が中断されました';
      $('doneText').textContent = `最初に開いたタブ（配布ページ）が閉じられたため、中断しました（保存できたファイル：${done + skip} / ${all.length} 件）。` +
        '先生から配られたリンクをもう一度開いて、同じ場所を選んでください。保存済みのファイルは自動で省略されます。';
    } else {
      $('progTitle').textContent = `${failed.length} 件のファイルを保存できませんでした`;
      $('doneText').textContent = `保存できたファイル：${done + skip} / ${all.length} 件。下のボタンで、失敗したファイルだけをもう一度ダウンロードできます。`;
      show('btnRetry');
      notifyOpener(`⚠ ${failed.length} 件保存できませんでした。保存画面の「もう一度」を押してください。`, true, true);
    }
    renderErrors();
  }

  async function retryFailed() {
    if (S.running) return;
    const failed = S.entries.filter((e) => e.status === 'err');
    if (!failed.length) return;
    if (!bridgeAlive()) {
      alert('最初に開いたタブ（配布ページ）が閉じられています。配られたリンクをもう一度開いてください。');
      return;
    }
    try {
      let perm = await S.rootDir.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') perm = await S.rootDir.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { alert('保存の許可が必要です。'); return; }
    } catch (_) { /* 確認できなければそのまま続行 */ }
    failed.forEach((e) => { e.status = 'wait'; e.error = ''; updateEntry(e); });
    renderErrors();
    await runEntries(failed);
  }

  /* ============ 進捗表示 ============ */

  let progTimer = 0;
  let lastNotify = 0;
  function addBytes(n) {
    S.bytesDone += n;
    if (!progTimer) progTimer = setTimeout(() => { progTimer = 0; updateProgress(); }, 250);
  }

  function updateProgress() {
    const all = S.entries;
    const total = all.length;
    const fin = all.filter((e) => e.status === 'done' || e.status === 'skip').length;
    const err = all.filter((e) => e.status === 'err').length;
    const totalBytes = S.manifest.totalSize || 0;
    let ratio = total ? fin / total : 1;
    if (totalBytes > 0) ratio = (ratio + Math.min(1, Math.max(0, S.bytesDone) / totalBytes)) / 2;
    if (fin === total) ratio = 1;
    $('barFill').style.width = (ratio * 100).toFixed(1) + '%';
    const text = `${fin} / ${total} 件 完了` + (err ? `（失敗 ${err} 件）` : '');
    $('progText').textContent = text;
    $('progBytes').textContent = totalBytes ? `${fmtSize(Math.max(0, S.bytesDone))} / 約 ${fmtSize(totalBytes)}` : '';
    if (S.running && Date.now() - lastNotify > 3000) {
      lastNotify = Date.now();
      notifyOpener('保存中：' + text + '　このタブは閉じないでください。', false, false);
    }
  }

  const ST_LABEL = { wait: '待機', run: '保存中', done: '完了', skip: '保存済', err: '失敗' };
  const ST_CLASS = { wait: '', run: 'st-run', done: 'st-done', skip: 'st-skip', err: 'st-err' };

  function renderFileList() {
    const ul = $('fileList'); ul.innerHTML = '';
    S.entries.forEach((e) => {
      const li = document.createElement('li');
      const st = document.createElement('span'); st.className = 'st';
      const nm = document.createElement('span'); nm.textContent = splitPath(e.f.path).join(' › ');
      li.append(st, nm); e.li = li; e.stEl = st; ul.appendChild(li);
      updateEntry(e);
    });
  }
  function updateEntry(e) {
    if (!e.stEl) return;
    e.stEl.textContent = ST_LABEL[e.status];
    e.stEl.className = 'st ' + ST_CLASS[e.status];
    e.li.title = e.error || '';
  }
  function renderErrors() {
    const failed = S.entries.filter((e) => e.status === 'err');
    const ul = $('errList'); ul.innerHTML = '';
    failed.forEach((e) => {
      const li = document.createElement('li');
      li.textContent = splitPath(e.f.path).join(' › ') + '：' + e.error;
      ul.appendChild(li);
    });
    if (failed.length) show('errBox'); else hide('errBox');
  }

  /* ============ スリープ防止・離脱警告 ============ */

  async function acquireWakeLock() {
    try { if ('wakeLock' in navigator) S.wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
  }
  function releaseWakeLock() {
    try { if (S.wakeLock) S.wakeLock.release(); } catch (_) {}
    S.wakeLock = null;
  }
  document.addEventListener('visibilitychange', () => {
    if (S.running && document.visibilityState === 'visible') acquireWakeLock();
  });
  window.addEventListener('beforeunload', (ev) => {
    if (S.running) { ev.preventDefault(); ev.returnValue = ''; }
  });

  $('btnRetry').onclick = retryFailed;
  $('btnAgain').onclick = () => { hide('progress'); show('ready'); };

  init().catch((e) => fatal('予期しないエラーが発生しました：' + (e && e.message ? e.message : e)));
})();
