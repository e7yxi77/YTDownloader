const $ = (id) => document.getElementById(id);

const ACTIVE = new Set(['queued', 'preparing', 'downloading', 'merging', 'converting', 'cancelling']);
const QUALITY_LABEL = {
  best: '최고 화질', 1080: '1080p', 720: '720p', 480: '480p', 360: '360p', mp3: 'MP3', m4a: 'M4A',
};
const STATUS_TEXT = {
  queued: '대기 중…',
  preparing: '영상 정보 확인 중…',
  merging: '영상과 오디오를 합치는 중…',
  cancelling: '취소하는 중…',
  cancelled: '취소됨',
};

const port = chrome.runtime.connect({ name: 'popup' });
let state = null;
let video = null;
let quality = null;
const jobEls = new Map();
const jobsById = new Map();
let toastTimer = null;

// ---------------------------------------------------------------------------
// current tab -> video
// ---------------------------------------------------------------------------

function parseYouTubeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m)\./, '');
  let id = null;
  if (host === 'youtu.be') {
    id = u.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else id = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1];
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  // YouTube Music URLs are kept as-is: Premium audio (256 kbps AAC) is only
  // offered when the video is requested through music.youtube.com.
  const isMusic = host === 'music.youtube.com';
  return {
    videoId: id,
    url: isMusic ? `https://music.youtube.com/watch?v=${id}` : `https://www.youtube.com/watch?v=${id}`,
    isMusic,
    isShort: u.pathname.startsWith('/shorts/'),
  };
}

function cleanTitle(title) {
  return title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube( Music)?$/, '').trim();
}

async function detectVideo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const parsed = tab?.url ? parseYouTubeUrl(tab.url) : null;
  if (!parsed) return null;
  return { ...parsed, title: cleanTitle(tab.title || '') };
}

// ---------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------

function formatBytes(n) {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatEta(sec) {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
    : `${m}:${String(s % 60).padStart(2, '0')}`;
}

function shortPath(p) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…\\${parts.slice(-2).join('\\')}` : p;
}

function statusText(job) {
  switch (job.status) {
    case 'downloading': {
      const parts = [];
      if (job.percent != null) parts.push(`${Math.floor(job.percent)}%`);
      if (job.totalBytes) parts.push(formatBytes(job.totalBytes));
      if (job.speed) parts.push(`${formatBytes(job.speed)}/s`);
      if (job.eta != null) parts.push(`${formatEta(job.eta)} 남음`);
      return parts.join(' · ') || '다운로드 중…';
    }
    case 'converting':
      return job.quality === 'mp3' ? 'MP3로 변환 중…' : '오디오 변환 중…';
    case 'done':
      return job.height && !['mp3', 'm4a'].includes(job.quality) ? `완료 · ${job.height}p` : '완료';
    case 'error':
      return job.error || '실패';
    default:
      return STATUS_TEXT[job.status] || job.status;
  }
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function selectQuality(q) {
  quality = q;
  for (const chip of document.querySelectorAll('.chip')) {
    chip.setAttribute('aria-checked', String(chip.dataset.q === q));
  }
}

function renderVideo() {
  $('video').hidden = !video;
  $('no-video').hidden = Boolean(video);
  if (!video) return;
  $('thumb').src = `https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`;
  $('video-title').textContent = video.title || video.videoId;
  $('video-title').title = video.title || '';
  $('video-sub').textContent = video.isMusic ? 'YouTube Music' : video.isShort ? 'YouTube Shorts' : 'YouTube';
}

function renderHost() {
  const host = state.host || {};
  const pill = $('host-status');
  pill.dataset.state = host.state === 'ok' ? 'ok' : host.state === 'error' ? 'error' : 'unknown';
  pill.textContent = host.state === 'ok' ? '준비됨' : host.state === 'error' ? '연결 안 됨' : '확인 중';

  const banner = $('host-banner');
  banner.replaceChildren();
  let message = null;
  if (host.state === 'error') {
    message = host.message;
  } else if (host.state === 'ok' && (!host.ffmpeg || !host.deno)) {
    const missing = [!host.ffmpeg && 'ffmpeg', !host.deno && 'deno'].filter(Boolean).join(', ');
    message = `${missing}을(를) 찾지 못해 일부 화질을 받을 수 없습니다. install.bat을 다시 실행하세요.`;
  }
  banner.hidden = !message;
  if (message) {
    banner.append(message, ' ');
    const retry = document.createElement('button');
    retry.className = 'link';
    retry.textContent = '다시 확인';
    retry.addEventListener('click', () => port.postMessage({ type: 'checkHost' }));
    banner.append(retry);
  }

  $('download').disabled = !video || !quality || host.state === 'error';
  $('ytdlp-ver').textContent = host.ytdlp || '—';
  $('update').disabled = host.state !== 'ok' || Boolean(host.updating);
  $('update').textContent = host.updating ? '업데이트 중…' : '업데이트';
}

function renderSettings() {
  const { settings, host, account } = state;
  const dir = settings.outDir || host?.defaultDir;
  $('open-dir').textContent = dir ? shortPath(dir) : '기본 다운로드 폴더';
  $('open-dir').title = dir ? `${dir}\n(클릭하면 폴더 열기)` : '';
  $('open-dir').disabled = !dir || host?.state !== 'ok';
  $('choose-dir').disabled = host?.state !== 'ok';

  $('use-account').checked = settings.useAccount;
  const accountState = $('account-state');
  accountState.className = 'v hint';
  if (!settings.useAccount) {
    accountState.textContent = '꺼짐';
  } else if (account?.loggedIn) {
    accountState.textContent = '· 로그인됨';
    accountState.classList.add('ok');
  } else {
    accountState.textContent = '· YouTube 로그인 안 됨';
    accountState.classList.add('warn');
  }
}

function upsertJob(job) {
  jobsById.set(job.id, job);
  let el = jobEls.get(job.id);
  if (!el) {
    el = $('job-template').content.firstElementChild.cloneNode(true);
    const id = job.id;
    el.querySelector('.job-cancel').addEventListener('click', () => port.postMessage({ type: 'cancel', id }));
    el.querySelector('.job-remove').addEventListener('click', () => port.postMessage({ type: 'remove', id }));
    el.querySelector('.job-reveal').addEventListener('click', () => {
      port.postMessage({ type: 'reveal', path: jobsById.get(id)?.path });
    });
    jobEls.set(job.id, el);
  }

  const active = ACTIVE.has(job.status);
  el.dataset.status = job.status;
  el.querySelector('.job-title').textContent = job.title;
  el.querySelector('.job-title').title = job.title;
  el.querySelector('.quality').textContent = QUALITY_LABEL[job.quality] || job.quality;
  el.querySelector('.job-cancel').hidden = !active || job.status === 'cancelling';
  el.querySelector('.job-remove').hidden = active;

  const bar = el.querySelector('.bar');
  const fill = el.querySelector('.fill');
  const known = job.status === 'downloading' && job.percent != null;
  bar.hidden = !active && job.status !== 'done';
  bar.classList.toggle('indeterminate', active && !known);
  fill.style.width = job.status === 'done' ? '100%' : known ? `${job.percent}%` : '';

  el.querySelector('.job-status').textContent = statusText(job);
  el.querySelector('.premium').hidden = !job.premium;
  el.querySelector('.account').hidden = !(job.usedAccount && job.status === 'done');
  el.querySelector('.job-reveal').hidden = !(job.status === 'done' && job.path);
  return el;
}

function renderJobs() {
  const list = $('jobs');
  const ids = new Set(state.jobs.map((j) => j.id));
  for (const [id, el] of jobEls) {
    if (!ids.has(id)) {
      el.remove();
      jobEls.delete(id);
      jobsById.delete(id);
    }
  }
  state.jobs.forEach((job, i) => {
    const el = upsertJob(job);
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
  });
  $('jobs-section').hidden = state.jobs.length === 0;
  $('clear').hidden = !state.jobs.some((j) => !ACTIVE.has(j.status));
}

function render() {
  if (!state) return;
  renderHost();
  renderSettings();
  renderJobs();
}

function showToast(text, isError) {
  const el = $('toast');
  el.textContent = text;
  el.classList.toggle('error', Boolean(isError));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 3000);
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

port.onMessage.addListener((msg) => {
  if (msg.type === 'state') {
    state = msg;
    if (quality == null) selectQuality(msg.settings.quality);
    render();
  } else if (msg.type === 'job' && state) {
    const i = state.jobs.findIndex((j) => j.id === msg.job.id);
    if (i >= 0) state.jobs[i] = msg.job;
    upsertJob(msg.job);
    $('clear').hidden = !state.jobs.some((j) => !ACTIVE.has(j.status));
  } else if (msg.type === 'toast') {
    showToast(msg.text, msg.isError);
  }
});

for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    selectQuality(chip.dataset.q);
    port.postMessage({ type: 'setSetting', key: 'quality', value: chip.dataset.q });
    if (state) renderHost();
  });
}

$('download').addEventListener('click', () => {
  if (!video || !quality) return;
  port.postMessage({ type: 'download', video, quality });
  const btn = $('download');
  btn.textContent = '추가됨 ✓';
  setTimeout(() => { btn.textContent = '다운로드'; }, 1200);
});

$('clear').addEventListener('click', () => port.postMessage({ type: 'clearFinished' }));
$('choose-dir').addEventListener('click', () => port.postMessage({ type: 'chooseFolder' }));
$('open-dir').addEventListener('click', () => {
  const dir = state?.settings.outDir || state?.host?.defaultDir;
  if (dir) port.postMessage({ type: 'reveal', path: dir });
});
$('use-account').addEventListener('change', (e) => {
  port.postMessage({ type: 'setSetting', key: 'useAccount', value: e.target.checked });
});
$('update').addEventListener('click', () => port.postMessage({ type: 'update' }));

detectVideo().then((v) => {
  video = v;
  renderVideo();
  if (state) renderHost();
});
