// Background service worker.
// Owns the native-messaging connection to the local yt-dlp host and the
// download list, so downloads keep going after the popup closes. An open
// native port also keeps this service worker alive while downloads run.

const HOST_NAME = 'com.ytdownloader.host';
const MAX_HISTORY = 30;
const IDLE_DISCONNECT_MS = 60_000;
const ACTIVE = new Set(['queued', 'preparing', 'downloading', 'merging', 'converting', 'cancelling']);
const DEFAULT_SETTINGS = { quality: 'best', outDir: null, useAccount: true };
// Cookies that only exist when signed in to YouTube.
const AUTH_COOKIES = new Set(['SAPISID', '__Secure-3PAPISID', '__Secure-1PAPISID', 'LOGIN_INFO']);

let port = null;
let idleTimer = null;
let nextRid = 1;
const pending = new Map(); // rid -> { resolve, reject, timer }
const popups = new Set();
let jobs = []; // newest first
let hostStatus = { state: 'unknown' };
let stateLoaded = null;

// ---------------------------------------------------------------------------
// persistent state
// ---------------------------------------------------------------------------

function loadState() {
  stateLoaded ??= chrome.storage.local.get({ jobs: [] }).then(({ jobs: saved }) => {
    // A job still marked active belonged to a host process that no longer exists.
    jobs = saved.map((j) =>
      ACTIVE.has(j.status)
        ? { ...j, status: 'error', error: '브라우저 또는 확장 프로그램이 다시 시작되어 중단되었습니다.' }
        : j,
    );
  });
  return stateLoaded;
}

function persist() {
  const active = jobs.filter((j) => ACTIVE.has(j.status));
  const finished = jobs.filter((j) => !ACTIVE.has(j.status)).slice(0, MAX_HISTORY);
  jobs = jobs.filter((j) => active.includes(j) || finished.includes(j));
  return chrome.storage.local.set({ jobs });
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get({ settings: {} });
  return { ...DEFAULT_SETTINGS, ...settings };
}

async function setSettings(patch) {
  const settings = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings });
  return settings;
}

// ---------------------------------------------------------------------------
// native host connection
// ---------------------------------------------------------------------------

function hostErrorMessage(raw = '') {
  if (/not found/i.test(raw)) {
    return '다운로드 프로그램(호스트)이 설치되어 있지 않습니다. 프로젝트 폴더의 install.bat을 실행하세요.';
  }
  if (/forbidden/i.test(raw)) {
    return '호스트가 이 확장 프로그램을 허용하지 않습니다. install.bat을 다시 실행하세요.';
  }
  if (/exited/i.test(raw)) {
    return '다운로드 프로그램이 비정상 종료되었습니다. host\\host.log를 확인하세요.';
  }
  return raw || '호스트 연결이 끊겼습니다.';
}

function connect() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const message = hostErrorMessage(chrome.runtime.lastError?.message);
    port = null;
    failPending(message);
    let changed = false;
    for (const job of jobs) {
      if (ACTIVE.has(job.status)) {
        Object.assign(job, { status: 'error', error: message });
        changed = true;
      }
    }
    hostStatus = { state: 'error', message };
    if (changed) persist();
    updateBadge();
    broadcastState();
  });
  return port;
}

function disconnectHost() {
  clearTimeout(idleTimer);
  if (!port) return;
  // port.disconnect() does not fire our own onDisconnect listener.
  port.disconnect();
  port = null;
  failPending('호스트 연결을 닫았습니다.');
}

function failPending(message) {
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(new Error(message));
  }
  pending.clear();
}

function request(type, data = {}, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const rid = nextRid++;
    const timer = timeoutMs
      ? setTimeout(() => {
          pending.delete(rid);
          reject(new Error('호스트가 응답하지 않습니다.'));
        }, timeoutMs)
      : null;
    pending.set(rid, { resolve, reject, timer });
    try {
      clearTimeout(idleTimer);
      connect().postMessage({ type, rid, ...data });
    } catch (err) {
      clearTimeout(timer);
      pending.delete(rid);
      reject(err);
    }
  });
}

// Close the host after a quiet minute so no Python process lingers.
function scheduleIdle() {
  clearTimeout(idleTimer);
  if (pending.size || jobs.some((j) => ACTIVE.has(j.status))) return;
  idleTimer = setTimeout(disconnectHost, IDLE_DISCONNECT_MS);
}

function onHostMessage(msg) {
  if (msg.type === 'reply') {
    const entry = pending.get(msg.rid);
    if (entry) {
      pending.delete(msg.rid);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error));
    }
    scheduleIdle();
    return;
  }
  if (msg.type === 'job') {
    const { type: _type, id, ...patch } = msg;
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    const statusChanged = patch.status && patch.status !== job.status;
    if (patch.status === 'done' && !patch.title) delete patch.title;
    Object.assign(job, patch);
    if (statusChanged) {
      persist();
      updateBadge();
      if (['done', 'error', 'cancelled'].includes(job.status)) {
        notify(job);
        scheduleIdle();
      }
    }
    broadcast({ type: 'job', job });
  }
}

async function checkHost() {
  hostStatus = { ...hostStatus, state: 'checking' };
  broadcastState();
  try {
    const result = await request('ping', {}, 20_000);
    hostStatus = { state: 'ok', ...result };
  } catch (err) {
    hostStatus = { state: 'error', message: hostErrorMessage(err.message) };
  }
  broadcastState();
  scheduleIdle();
}

// ---------------------------------------------------------------------------
// YouTube account (cookies)
// ---------------------------------------------------------------------------

async function youtubeCookies() {
  try {
    return await chrome.cookies.getAll({ domain: 'youtube.com' });
  } catch {
    return [];
  }
}

async function accountStatus() {
  const cookies = await youtubeCookies();
  return { loggedIn: cookies.some((c) => AUTH_COOKIES.has(c.name)) };
}

// Netscape cookies.txt format, which yt-dlp reads with --cookies.
function toCookiesTxt(cookies) {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of cookies) {
    const domain = c.hostOnly || c.domain.startsWith('.') ? c.domain : `.${c.domain}`;
    lines.push(
      [
        domain,
        c.hostOnly ? 'FALSE' : 'TRUE',
        c.path,
        c.secure ? 'TRUE' : 'FALSE',
        c.session || !c.expirationDate ? '0' : String(Math.floor(c.expirationDate)),
        c.name,
        c.value,
      ].join('\t'),
    );
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// downloads
// ---------------------------------------------------------------------------

async function startDownload(video, quality) {
  await loadState();
  if (jobs.some((j) => j.videoId === video.videoId && j.quality === quality && ACTIVE.has(j.status))) {
    throw new Error('이미 같은 영상을 같은 화질로 받고 있습니다.');
  }
  const settings = await getSettings();
  let cookies = null;
  if (settings.useAccount) {
    const list = await youtubeCookies();
    if (list.length) cookies = toCookiesTxt(list);
  }

  const job = {
    id: crypto.randomUUID(),
    videoId: video.videoId,
    url: video.url,
    title: video.title || video.videoId,
    quality,
    usedAccount: Boolean(cookies),
    status: 'queued',
    createdAt: Date.now(),
  };
  jobs.unshift(job);
  await persist();
  updateBadge();
  broadcastState();

  try {
    clearTimeout(idleTimer);
    connect().postMessage({
      type: 'download',
      id: job.id,
      url: job.url,
      quality,
      outDir: settings.outDir,
      cookies,
    });
  } catch (err) {
    Object.assign(job, { status: 'error', error: hostErrorMessage(err.message) });
    persist();
    updateBadge();
    broadcastState();
  }
}

function cancelJob(id) {
  const job = jobs.find((j) => j.id === id);
  if (!job || !ACTIVE.has(job.status)) return;
  if (port) {
    port.postMessage({ type: 'cancel', id });
  } else {
    job.status = 'cancelled';
    persist();
    updateBadge();
    broadcastState();
  }
}

async function reveal(path) {
  await request('reveal', { path }, 10_000);
}

// ---------------------------------------------------------------------------
// UI feedback: badge, notifications, popup
// ---------------------------------------------------------------------------

function updateBadge() {
  const n = jobs.filter((j) => ACTIVE.has(j.status)).length;
  chrome.action.setBadgeText({ text: n ? String(n) : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
}

function notify(job) {
  if (job.status === 'done') {
    chrome.notifications.create(`done:${job.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '다운로드 완료',
      message: job.title || '',
      contextMessage: '클릭하면 폴더에서 보여줍니다',
    });
  } else if (job.status === 'error') {
    chrome.notifications.create(`error:${job.id}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: '다운로드 실패',
      message: (job.error || '').split('\n')[0].slice(0, 200),
    });
  }
}

chrome.notifications.onClicked.addListener(async (notificationId) => {
  chrome.notifications.clear(notificationId);
  if (!notificationId.startsWith('done:')) return;
  await loadState();
  const job = jobs.find((j) => j.id === notificationId.slice(5));
  if (job?.path) reveal(job.path).catch(() => {});
});

function broadcast(msg) {
  for (const p of popups) {
    try {
      p.postMessage(msg);
    } catch {
      popups.delete(p);
    }
  }
}

async function snapshot() {
  return {
    type: 'state',
    jobs,
    settings: await getSettings(),
    host: hostStatus,
    account: await accountStatus(),
  };
}

async function broadcastState() {
  if (popups.size) broadcast(await snapshot());
}

function toast(text, isError = false) {
  broadcast({ type: 'toast', text, isError });
}

async function handlePopupMessage(msg) {
  switch (msg.type) {
    case 'download':
      await startDownload(msg.video, msg.quality);
      break;
    case 'cancel':
      cancelJob(msg.id);
      break;
    case 'remove':
      jobs = jobs.filter((j) => j.id !== msg.id || ACTIVE.has(j.status));
      await persist();
      broadcastState();
      break;
    case 'clearFinished':
      jobs = jobs.filter((j) => ACTIVE.has(j.status));
      await persist();
      broadcastState();
      break;
    case 'reveal':
      try {
        await reveal(msg.path);
      } catch (err) {
        const gone = /not found/i.test(err.message);
        toast(gone ? '파일을 찾을 수 없습니다. 이동되었거나 삭제되었을 수 있습니다.' : err.message, true);
      }
      break;
    case 'setSetting':
      await setSettings({ [msg.key]: msg.value });
      broadcastState();
      break;
    case 'chooseFolder': {
      // The popup closes when the folder dialog takes focus, so the result
      // is saved here rather than handed back to the popup.
      const settings = await getSettings();
      const folder = await request('chooseFolder', { initial: settings.outDir || hostStatus.defaultDir });
      if (folder) await setSettings({ outDir: folder });
      broadcastState();
      break;
    }
    case 'update': {
      hostStatus = { ...hostStatus, updating: true };
      broadcastState();
      try {
        const version = await request('update');
        disconnectHost(); // the next host process loads the new yt-dlp
        await checkHost();
        toast(`yt-dlp ${version} 버전으로 업데이트했습니다.`);
      } finally {
        delete hostStatus.updating;
        broadcastState();
      }
      break;
    }
    case 'checkHost':
      await checkHost();
      break;
    default:
      break;
  }
}

chrome.runtime.onConnect.addListener(async (p) => {
  if (p.name !== 'popup') return;
  popups.add(p);
  p.onDisconnect.addListener(() => popups.delete(p));
  p.onMessage.addListener((msg) => {
    handlePopupMessage(msg).catch((err) => toast(err.message, true));
  });
  await loadState();
  p.postMessage(await snapshot());
  // Starting the host now also warms it up for a quick download start.
  if (!port) checkHost();
});

loadState().then(updateBadge);
