/**
 * YouTube Downloader & Converter Pro - Popup Controller
 * Communicates with the Node.js backend & background service worker,
 * handles format options, persistent job state, and safe DOM rendering.
 */

const DEFAULT_SERVER_URL = 'http://localhost:23458';
const LEGACY_PORT_3000_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):3000\/?$/i;
let serverBase = DEFAULT_SERVER_URL;
let userSettings = {
  serverUrl: serverBase,
  preferredType: 'video',
  preferredVideoQuality: 'best',
  preferredVideoFormat: 'mp4',
  preferredAudioFormat: 'mp3',
  preferredAudioBitrate: '192k',
  autoSave: true
};

// State
let currentVideoInfo = null;
let currentJobId = null;
let activeType = 'video'; // 'video' | 'audio'
let completedDownloadUrl = null;
let completedFileName = null;

// DOM Elements
const statusPill = document.getElementById('statusPill');
const statusLabel = document.getElementById('statusLabel');
const offlineCard = document.getElementById('offlineCard');
const copyCmdBtn = document.getElementById('copyCmdBtn');
const btnRetryConnection = document.getElementById('btnRetryConnection');

const videoUrlInput = document.getElementById('videoUrlInput');
const clearUrlBtn = document.getElementById('clearUrlBtn');
const fetchInfoBtn = document.getElementById('fetchInfoBtn');

const infoLoader = document.getElementById('infoLoader');
const videoPreviewCard = document.getElementById('videoPreviewCard');
const videoThumb = document.getElementById('videoThumb');
const videoDuration = document.getElementById('videoDuration');
const videoTitle = document.getElementById('videoTitle');
const videoChannel = document.getElementById('videoChannel');

const tabVideo = document.getElementById('tabVideo');
const tabAudio = document.getElementById('tabAudio');
const paneVideo = document.getElementById('paneVideo');
const paneAudio = document.getElementById('paneAudio');

const videoQualitySelect = document.getElementById('videoQualitySelect');
const videoFormatSelect = document.getElementById('videoFormatSelect');
const audioFormatSelect = document.getElementById('audioFormatSelect');
const audioBitrateSelect = document.getElementById('audioBitrateSelect');

const startDownloadBtn = document.getElementById('startDownloadBtn');
const downloadBtnText = document.getElementById('downloadBtnText');

const progressCard = document.getElementById('progressCard');
const progressStage = document.getElementById('progressStage');
const progressPct = document.getElementById('progressPct');
const progressFill = document.getElementById('progressFill');
const metricSpeed = document.getElementById('metricSpeed');
const metricEta = document.getElementById('metricEta');
const cancelJobBtn = document.getElementById('cancelJobBtn');

const completedCard = document.getElementById('completedCard');
const completedFileNameEl = document.getElementById('completedFileName');
const btnSaveFile = document.getElementById('btnSaveFile');
const btnNewDownload = document.getElementById('btnNewDownload');

const toggleHistoryBtn = document.getElementById('toggleHistoryBtn');
const historyArrow = document.getElementById('historyArrow');
const historyList = document.getElementById('historyList');
const historyItems = document.getElementById('historyItems');
const historyEmpty = document.getElementById('historyEmpty');

// -------------------------------------------------------------
// 0. Settings Sync
// -------------------------------------------------------------
async function loadSettings() {
  try {
    const res = await Promise.race([
      chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }),
      new Promise((resolve) => setTimeout(() => resolve(null), 800))
    ]);
    if (res?.success && res.settings) {
      userSettings = { ...userSettings, ...res.settings };
      if (!userSettings.serverUrl || LEGACY_PORT_3000_RE.test(userSettings.serverUrl)) {
        userSettings.serverUrl = DEFAULT_SERVER_URL;
        persistSettings({ serverUrl: DEFAULT_SERVER_URL });
      }
      serverBase = userSettings.serverUrl;

      if (userSettings.preferredVideoFormat) {
        videoFormatSelect.value = userSettings.preferredVideoFormat;
      }
      if (userSettings.preferredAudioFormat) {
        audioFormatSelect.value = userSettings.preferredAudioFormat;
      }
      if (userSettings.preferredAudioBitrate) {
        audioBitrateSelect.value = userSettings.preferredAudioBitrate;
      }
      if (userSettings.preferredType === 'audio') {
        switchType('audio', false);
      }
    }
  } catch (err) {
    console.warn('Could not load settings:', err);
  }
}

function persistSettings(partial) {
  userSettings = { ...userSettings, ...partial };
  chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: partial }).catch(() => {});
}

// -------------------------------------------------------------
// 1. Connection check with Node server (with localhost/127.0.0.1 fallback)
// -------------------------------------------------------------
async function checkBackendConnection() {
  statusPill.className = 'status-indicator';
  statusLabel.textContent = 'Verificando...';

  const candidates = new Set([serverBase]);
  if (serverBase.includes('localhost')) {
    candidates.add(serverBase.replace('localhost', '127.0.0.1'));
  } else if (serverBase.includes('127.0.0.1')) {
    candidates.add(serverBase.replace('127.0.0.1', 'localhost'));
  }
  candidates.add(DEFAULT_SERVER_URL);
  candidates.add('http://127.0.0.1:23458');

  for (const candidate of candidates) {
    try {
      const res = await fetch(`${candidate}/api/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(2500)
      });
      if (res.ok) {
        serverBase = candidate;
        statusPill.className = 'status-indicator online';
        statusLabel.textContent = 'Conectado';
        offlineCard.style.display = 'none';
        startDownloadBtn.disabled = false;
        return true;
      }
      console.warn(`Backend health check on ${candidate} returned HTTP ${res.status}`);
    } catch (err) {
      console.warn(`Backend health check failed on ${candidate}:`, err?.message || err);
    }
  }

  // Fallback via background service worker
  try {
    const swRes = await chrome.runtime.sendMessage({ type: 'CHECK_BACKEND' });
    if (swRes?.online) {
      if (swRes.serverUrl) serverBase = swRes.serverUrl;
      statusPill.className = 'status-indicator online';
      statusLabel.textContent = 'Conectado';
      offlineCard.style.display = 'none';
      startDownloadBtn.disabled = false;
      return true;
    }
  } catch (err) {
    console.warn('Service worker CHECK_BACKEND fallback failed:', err?.message || err);
  }

  statusPill.className = 'status-indicator offline';
  statusLabel.textContent = 'Offline';
  offlineCard.style.display = 'flex';
  startDownloadBtn.disabled = true;
  return false;
}

// -------------------------------------------------------------
// 2. Tab URL Auto-Detection
// -------------------------------------------------------------
async function detectActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url) {
      const url = tab.url;
      const isYouTube = /(?:youtube\.com\/(?:watch|shorts|embed|live)|youtu\.be\/)/i.test(url);
      const isInstagram = /(?:instagram\.com\/(?:p|reel|reels)\/)/i.test(url);
      const isFacebook = /(?:facebook\.com\/(?:watch|reel|reels|share|.*videos?|video\.php)|fb\.watch\/)/i.test(url);
      if (isYouTube || isInstagram || isFacebook) {
        videoUrlInput.value = url;
        clearUrlBtn.style.display = 'block';
        await loadVideoInfo(url);
      }
    }
  } catch (err) {
    console.warn('Could not inspect tab:', err);
  }
}

// -------------------------------------------------------------
// 3. Fetch Video Info & Dynamic Qualities
// -------------------------------------------------------------
async function loadVideoInfo(url) {
  if (!url || !url.trim()) return;

  const isOnline = await checkBackendConnection();
  if (!isOnline) return;

  infoLoader.style.display = 'flex';
  videoPreviewCard.style.display = 'none';

  try {
    const res = await fetch(`${serverBase}/api/info?url=${encodeURIComponent(url.trim())}`, {
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      throw new Error(errorData.error || 'No se pudo cargar la información del video');
    }

    const data = await res.json();
    currentVideoInfo = data;

    // Fill UI safely
    videoThumb.src = data.thumbnail || '';
    videoDuration.textContent = data.durationFormatted || '0:00';
    videoTitle.textContent = data.title;
    videoTitle.title = data.title;
    videoChannel.textContent = data.uploader || 'Canal desconocido';

    // Populate video qualities safely
    if (data.videoQualities && data.videoQualities.length > 0) {
      const options = data.videoQualities.map((q) => {
        const opt = document.createElement('option');
        opt.value = q.id;
        opt.textContent = q.label;
        return opt;
      });
      videoQualitySelect.replaceChildren(...options);
    }

    infoLoader.style.display = 'none';
    videoPreviewCard.style.display = 'flex';
    updateDownloadButtonText();
  } catch (err) {
    infoLoader.style.display = 'none';
    alert(`Error: ${err.message}`);
  }
}

// -------------------------------------------------------------
// 4. Mode Switching (Video vs Audio)
// -------------------------------------------------------------
function switchType(type, save = true) {
  activeType = type;
  if (type === 'video') {
    tabVideo.classList.add('active');
    tabAudio.classList.remove('active');
    paneVideo.style.display = 'block';
    paneAudio.style.display = 'none';
  } else {
    tabAudio.classList.add('active');
    tabVideo.classList.remove('active');
    paneAudio.style.display = 'block';
    paneVideo.style.display = 'none';
  }
  if (save) {
    persistSettings({ preferredType: type });
  }
  updateDownloadButtonText();
}

function updateDownloadButtonText() {
  if (activeType === 'video') {
    const format = (videoFormatSelect.value || 'mp4').toUpperCase();
    const quality = videoQualitySelect.options[videoQualitySelect.selectedIndex]?.text.split(' ')[0] || '';
    downloadBtnText.textContent = `Descargar Video (${format} ${quality})`;
  } else {
    const format = (audioFormatSelect.value || 'mp3').toUpperCase();
    const bitrate = audioBitrateSelect.value || '192k';
    downloadBtnText.textContent = `Convertir a Audio (${format} - ${bitrate})`;
  }
}

// -------------------------------------------------------------
// 5. Start Download via Service Worker (Survives Popup Close)
// -------------------------------------------------------------
async function handleStartDownload() {
  const url = videoUrlInput.value.trim();
  if (!url) {
    alert('Por favor, ingresa una URL válida de YouTube, Instagram o Facebook.');
    videoUrlInput.focus();
    return;
  }

  const isOnline = await checkBackendConnection();
  if (!isOnline) {
    alert('El servidor Node.js no está activo. Inícialo con "npm start" en la terminal.');
    return;
  }

  const type = activeType;
  const format = type === 'video' ? videoFormatSelect.value : audioFormatSelect.value;
  const quality = type === 'video' ? videoQualitySelect.value : audioBitrateSelect.value;
  const title = currentVideoInfo ? currentVideoInfo.title : 'video';

  startDownloadBtn.disabled = true;
  downloadBtnText.textContent = 'Preparando...';

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'START_BACKEND_DOWNLOAD',
      payload: {
        url,
        type,
        format,
        quality,
        title,
        saveAs: !userSettings.autoSave
      }
    });

    if (!res?.success) {
      throw new Error(res?.error || 'Error al iniciar la descarga');
    }

    currentJobId = res.jobId;
    renderJobUpdate({
      jobId: res.jobId,
      status: 'queued',
      percent: 0,
      speed: '--',
      eta: '--',
      stageMessage: type === 'audio' ? 'Iniciando descarga de audio...' : 'Iniciando descarga de video...'
    });
  } catch (err) {
    alert(`Error: ${err.message}`);
    startDownloadBtn.disabled = false;
    updateDownloadButtonText();
  }
}

function renderJobUpdate(data) {
  if (!data) return;
  if (currentJobId && data.jobId && data.jobId !== currentJobId) return;

  currentJobId = data.jobId || currentJobId;

  if (['queued', 'downloading', 'converting'].includes(data.status)) {
    const pct = Math.round(data.percent || 0);
    progressCard.style.display = 'flex';
    completedCard.style.display = 'none';
    startDownloadBtn.disabled = true;
    progressFill.style.width = `${pct}%`;
    progressPct.textContent = `${pct}%`;
    metricSpeed.textContent = data.speed || '--';
    metricEta.textContent = data.eta || '--';
    if (data.stageMessage) {
      progressStage.textContent = data.stageMessage;
    }
  } else if (data.status === 'ready') {
    onJobCompleted(data);
  } else if (data.status === 'error') {
    onJobError(data.error || 'Error inesperado durante la descarga', false);
  } else if (data.status === 'cancelled' || data.status === 'expired') {
    progressCard.style.display = 'none';
    startDownloadBtn.disabled = false;
    updateDownloadButtonText();
  }
}

async function restoreActiveJob() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_JOB' });
    const job = res?.activeJob;
    if (!job) return;

    if (['queued', 'downloading', 'converting'].includes(job.status)) {
      currentJobId = job.jobId;
      renderJobUpdate(job);
    } else if (job.status === 'ready' && job.downloadUrl) {
      currentJobId = job.jobId;
      renderJobUpdate(job);
    }
  } catch (err) {
    console.warn('Could not restore active job:', err);
  }
}

// Listen for real-time updates forwarded by the service worker
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'DOWNLOAD_JOB_UPDATE' && message.data) {
    renderJobUpdate(message.data);
  }
});

// -------------------------------------------------------------
// 6. Finished & Error Handlers
// -------------------------------------------------------------
function onJobCompleted(jobData) {
  progressCard.style.display = 'none';
  completedCard.style.display = 'flex';
  startDownloadBtn.disabled = false;
  updateDownloadButtonText();

  completedDownloadUrl = `${serverBase}${jobData.downloadUrl}`;
  completedFileName = jobData.fileName || 'media_download';
  completedFileNameEl.textContent = completedFileName;
}

function onJobError(errorMessage, notify = true) {
  progressCard.style.display = 'none';
  startDownloadBtn.disabled = false;
  updateDownloadButtonText();
  alert(`Error en la descarga: ${errorMessage}`);

  if (notify) {
    chrome.runtime.sendMessage({
      type: 'NOTIFY_ERROR',
      error: errorMessage
    }).catch(() => {});
  }
}

// -------------------------------------------------------------
// 7. Save file via Chrome Downloads API
// -------------------------------------------------------------
async function triggerFileSave() {
  if (!completedDownloadUrl) return;

  chrome.runtime.sendMessage({
    type: 'DOWNLOAD_FILE',
    url: completedDownloadUrl,
    fileName: completedFileName,
    saveAs: true
  }, (response) => {
    if (chrome.runtime.lastError || (response && !response.success)) {
      window.open(completedDownloadUrl, '_blank');
    }
  });
}

// -------------------------------------------------------------
// 8. Cancel Active Download
// -------------------------------------------------------------
async function cancelCurrentJob() {
  if (!currentJobId) return;

  await chrome.runtime.sendMessage({
    type: 'CANCEL_BACKEND_DOWNLOAD',
    jobId: currentJobId
  }).catch(() => {});

  currentJobId = null;
  progressCard.style.display = 'none';
  startDownloadBtn.disabled = false;
  updateDownloadButtonText();
}

// -------------------------------------------------------------
// 9. Recent Downloads Drawer (Safe DOM construction, no innerHTML)
// -------------------------------------------------------------
async function loadHistory() {
  try {
    const res = await fetch(`${serverBase}/api/history`, {
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return;
    const history = await res.json();

    if (!history || history.length === 0) {
      historyEmpty.style.display = 'block';
      historyItems.replaceChildren();
      return;
    }

    historyEmpty.style.display = 'none';

    const nodes = history.map((item) => {
      const el = document.createElement('div');
      el.className = 'history-item';

      const info = document.createElement('div');
      info.className = 'history-item-info';

      const titleEl = document.createElement('div');
      titleEl.className = 'history-item-title';
      titleEl.textContent = item.title || 'Sin título';
      titleEl.title = item.title || '';

      const badges = document.createElement('div');
      const fmtBadge = document.createElement('span');
      fmtBadge.className = 'history-item-badge';
      fmtBadge.textContent = (item.format || 'MP4').toUpperCase();

      const sizeBadge = document.createElement('span');
      sizeBadge.className = 'history-item-badge';
      sizeBadge.textContent = item.fileSize || item.quality || '';

      badges.append(fmtBadge, document.createTextNode(' '), sizeBadge);
      info.append(titleEl, badges);
      el.appendChild(info);

      if (item.status === 'ready' && item.downloadUrl) {
        const dlBtn = document.createElement('button');
        dlBtn.className = 'history-item-btn';
        dlBtn.textContent = 'Guardar';
        const fullUrl = `${serverBase}${item.downloadUrl}`;
        const fileName = item.fileName || 'media_download';
        dlBtn.addEventListener('click', () => {
          chrome.runtime.sendMessage({
            type: 'DOWNLOAD_FILE',
            url: fullUrl,
            fileName,
            saveAs: true
          });
        });
        el.appendChild(dlBtn);
      } else {
        const statusSpan = document.createElement('span');
        statusSpan.style.color = '#9ba1b0';
        statusSpan.style.fontSize = '10px';
        statusSpan.textContent = item.status === 'expired' ? 'Expirado' : item.status;
        el.appendChild(statusSpan);
      }

      return el;
    });

    historyItems.replaceChildren(...nodes);
  } catch (err) {
    console.warn('Could not load history:', err);
  }
}

// -------------------------------------------------------------
// 10. Event Listeners Setup
// -------------------------------------------------------------
function setupEventListeners() {
  btnRetryConnection.addEventListener('click', checkBackendConnection);
  statusPill.addEventListener('click', checkBackendConnection);

  copyCmdBtn.addEventListener('click', () => {
    navigator.clipboard.writeText('npm start');
    copyCmdBtn.textContent = '✓';
    setTimeout(() => { copyCmdBtn.textContent = '📋'; }, 2000);
  });

  videoUrlInput.addEventListener('input', () => {
    clearUrlBtn.style.display = videoUrlInput.value ? 'block' : 'none';
  });

  videoUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      loadVideoInfo(videoUrlInput.value.trim());
    }
  });

  clearUrlBtn.addEventListener('click', () => {
    videoUrlInput.value = '';
    clearUrlBtn.style.display = 'none';
    videoPreviewCard.style.display = 'none';
    currentVideoInfo = null;
    videoUrlInput.focus();
  });

  fetchInfoBtn.addEventListener('click', () => {
    loadVideoInfo(videoUrlInput.value.trim());
  });

  tabVideo.addEventListener('click', () => switchType('video'));
  tabAudio.addEventListener('click', () => switchType('audio'));

  videoQualitySelect.addEventListener('change', updateDownloadButtonText);
  videoFormatSelect.addEventListener('change', () => {
    persistSettings({ preferredVideoFormat: videoFormatSelect.value });
    updateDownloadButtonText();
  });
  audioFormatSelect.addEventListener('change', () => {
    persistSettings({ preferredAudioFormat: audioFormatSelect.value });
    updateDownloadButtonText();
  });
  audioBitrateSelect.addEventListener('change', () => {
    persistSettings({ preferredAudioBitrate: audioBitrateSelect.value });
    updateDownloadButtonText();
  });

  startDownloadBtn.addEventListener('click', handleStartDownload);
  cancelJobBtn.addEventListener('click', cancelCurrentJob);
  btnSaveFile.addEventListener('click', triggerFileSave);

  btnNewDownload.addEventListener('click', () => {
    completedCard.style.display = 'none';
    progressCard.style.display = 'none';
    currentJobId = null;
    chrome.runtime.sendMessage({ type: 'CLEAR_ACTIVE_JOB' }).catch(() => {});
    updateDownloadButtonText();
  });

  toggleHistoryBtn.addEventListener('click', () => {
    const isClosed = historyList.style.display === 'none';
    historyList.style.display = isClosed ? 'flex' : 'none';
    if (historyArrow) historyArrow.style.transform = isClosed ? 'rotate(180deg)' : 'rotate(0deg)';
    if (isClosed) {
      loadHistory();
    }
  });
}

// -------------------------------------------------------------
// 11. App Initialization
// -------------------------------------------------------------
document.addEventListener('DOMContentLoaded', async () => {
  await loadSettings();
  setupEventListeners();
  updateDownloadButtonText();

  const isOnline = await checkBackendConnection();
  if (isOnline) {
    await restoreActiveJob();
    await detectActiveTab();
  }
});
