'use strict';

const TOKEN_STORAGE_KEY = 'ytdl_remote_auth_token';
const TERMINAL_STATUSES = new Set(['ready', 'error', 'cancelled', 'expired']);
const ACTIVE_STATUSES = new Set(['queued', 'downloading', 'converting']);

// State
let authRequired = false;
let authToken = sessionStorage.getItem(TOKEN_STORAGE_KEY) || '';
const jobsMap = new Map();
const sseMap = new Map();
const autoDownloadedIds = new Set();

// DOM Elements
const serverStatusPill = document.getElementById('serverStatusPill');
const serverStatusText = document.getElementById('serverStatusText');
const ttlChip = document.getElementById('ttlChip');
const authLogoutBtn = document.getElementById('authLogoutBtn');

const downloadForm = document.getElementById('downloadForm');
const urlsInput = document.getElementById('urlsInput');
const urlCountChip = document.getElementById('urlCountChip');
const pasteBtn = document.getElementById('pasteBtn');
const analyzeBtn = document.getElementById('analyzeBtn');
const clearBtn = document.getElementById('clearBtn');

const previewCard = document.getElementById('previewCard');
const previewThumb = document.getElementById('previewThumb');
const previewDuration = document.getElementById('previewDuration');
const previewTitle = document.getElementById('previewTitle');
const previewUploader = document.getElementById('previewUploader');

const videoOptions = document.getElementById('videoOptions');
const audioOptions = document.getElementById('audioOptions');
const videoQuality = document.getElementById('videoQuality');
const videoFormat = document.getElementById('videoFormat');
const audioFormat = document.getElementById('audioFormat');
const audioBitrate = document.getElementById('audioBitrate');
const autoDownloadCheck = document.getElementById('autoDownloadCheck');

const statusBanner = document.getElementById('statusBanner');
const submitBtn = document.getElementById('submitBtn');
const submitBtnText = document.getElementById('submitBtnText');

const jobsEmpty = document.getElementById('jobsEmpty');
const jobsList = document.getElementById('jobsList');
const refreshJobsBtn = document.getElementById('refreshJobsBtn');

const authDialog = document.getElementById('authDialog');
const authForm = document.getElementById('authForm');
const tokenInput = document.getElementById('tokenInput');
const toggleTokenBtn = document.getElementById('toggleTokenBtn');
const authError = document.getElementById('authError');

let currentAnalyzedInfo = null;

// -------------------------------------------------------------
// Helpers
// -------------------------------------------------------------
function getSelectedType() {
  const checked = downloadForm.querySelector('input[name="downloadType"]:checked');
  return checked ? checked.value : 'video';
}

function parseUrls(rawText) {
  return String(rawText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function buildUrlWithToken(relativePath) {
  if (!authToken) return relativePath;
  const separator = relativePath.includes('?') ? '&' : '?';
  return `${relativePath}${separator}token=${encodeURIComponent(authToken)}`;
}

async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401 && authRequired) {
    openAuthDialog('Tu sesión expiró o el token es inválido.');
  }
  return response;
}

function showBanner(message, variant = 'info') {
  if (!message) {
    statusBanner.hidden = true;
    statusBanner.textContent = '';
    return;
  }
  statusBanner.textContent = message;
  statusBanner.className = `status-banner ${variant === 'error' ? 'error' : variant === 'success' ? 'success' : ''}`;
  statusBanner.hidden = false;
}

function triggerBrowserDownload(downloadUrl, fileName) {
  const a = document.createElement('a');
  a.href = buildUrlWithToken(downloadUrl);
  a.download = fileName || '';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 250);
}

// -------------------------------------------------------------
// Health & Auth
// -------------------------------------------------------------
async function checkServerHealth() {
  try {
    const res = await apiFetch('/api/health', { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    authRequired = Boolean(data.authRequired);
    serverStatusPill.className = 'status-pill online';
    serverStatusText.textContent = 'Backend activo';

    if (typeof data.fileTtlMinutes === 'number') {
      ttlChip.textContent = `TTL: ${data.fileTtlMinutes} min`;
    }

    authLogoutBtn.hidden = !(authRequired && authToken);
    return data;
  } catch {
    serverStatusPill.className = 'status-pill offline';
    serverStatusText.textContent = 'Sin conexión';
    return null;
  }
}

function openAuthDialog(errorMessage = '') {
  authError.textContent = errorMessage;
  authError.hidden = !errorMessage;
  if (!authDialog.open) {
    authDialog.showModal();
    tokenInput.focus();
  }
}

async function verifyAndSaveToken(candidateToken) {
  const res = await fetch('/api/auth/verify', {
    headers: { Authorization: `Bearer ${candidateToken}` },
    signal: AbortSignal.timeout(4000)
  });
  if (!res.ok) {
    throw new Error('Token inválido.');
  }
  authToken = candidateToken;
  sessionStorage.setItem(TOKEN_STORAGE_KEY, candidateToken);
  authLogoutBtn.hidden = false;
  if (authDialog.open) authDialog.close();
  await checkServerHealth();
  await loadHistory();
}

// -------------------------------------------------------------
// URL Parsing & Preview
// -------------------------------------------------------------
function updateUrlCounter() {
  const urls = parseUrls(urlsInput.value);
  if (urls.length > 1) {
    urlCountChip.textContent = `${urls.length} enlaces (lote)`;
    urlCountChip.hidden = false;
    analyzeBtn.disabled = true;
    previewCard.hidden = true;
    currentAnalyzedInfo = null;
  } else {
    urlCountChip.hidden = true;
    analyzeBtn.disabled = false;
  }
}

async function analyzeSingleUrl() {
  const urls = parseUrls(urlsInput.value);
  if (urls.length !== 1) {
    showBanner('Para analizar metadatos, deja exactamente un enlace.', 'error');
    urlsInput.focus();
    return;
  }

  showBanner('Consultando metadatos del enlace...', 'info');
  analyzeBtn.disabled = true;

  try {
    const res = await apiFetch(`/api/info?url=${encodeURIComponent(urls[0])}`, {
      signal: AbortSignal.timeout(30000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'No se pudo analizar el enlace.');
    }

    currentAnalyzedInfo = data;
    previewThumb.src = data.thumbnail || '';
    previewDuration.textContent = data.durationFormatted || '0:00';
    previewTitle.textContent = data.title || 'Video';
    previewUploader.textContent = data.uploader || 'Desconocido';

    if (Array.isArray(data.videoQualities) && data.videoQualities.length > 0) {
      const options = data.videoQualities.map((q) => {
        const opt = document.createElement('option');
        opt.value = q.id;
        opt.textContent = q.label;
        return opt;
      });
      videoQuality.replaceChildren(...options);
    }

    previewCard.hidden = false;
    showBanner('', 'info');
  } catch (err) {
    previewCard.hidden = true;
    showBanner(err.message, 'error');
  } finally {
    analyzeBtn.disabled = false;
  }
}

// -------------------------------------------------------------
// SSE & Jobs Rendering (No innerHTML)
// -------------------------------------------------------------
function subscribeJobProgress(jobId) {
  if (!jobId || sseMap.has(jobId)) return;
  const es = new EventSource(buildUrlWithToken(`/api/progress/${jobId}`));
  sseMap.set(jobId, es);

  es.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      const existing = jobsMap.get(jobId) || { id: jobId, createdAt: Date.now() };
      const updated = { ...existing, ...data, id: data.jobId || jobId };
      jobsMap.set(jobId, updated);
      renderJobsList();

      if (updated.status === 'ready' && updated.downloadUrl) {
        if (autoDownloadCheck.checked && !autoDownloadedIds.has(jobId)) {
          autoDownloadedIds.add(jobId);
          triggerBrowserDownload(updated.downloadUrl, updated.fileName);
        }
        loadHistory();
      }

      if (TERMINAL_STATUSES.has(updated.status)) {
        es.close();
        sseMap.delete(jobId);
      }
    } catch (err) {
      console.error('Error parsing SSE event:', err);
    }
  };

  es.onerror = () => {
    const job = jobsMap.get(jobId);
    if (job && TERMINAL_STATUSES.has(job.status)) {
      es.close();
      sseMap.delete(jobId);
    }
  };
}

function renderJobsList() {
  const items = Array.from(jobsMap.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  if (items.length === 0) {
    jobsEmpty.hidden = false;
    jobsList.replaceChildren();
    return;
  }

  jobsEmpty.hidden = true;

  const cards = items.map((job) => {
    const card = document.createElement('article');
    card.className = 'job-card';

    const top = document.createElement('div');
    top.className = 'job-top';

    const titleEl = document.createElement('h3');
    titleEl.className = 'job-title';
    titleEl.textContent = job.title || job.fileName || 'Descarga';

    const badges = document.createElement('div');
    badges.className = 'job-badges';

    const formatTag = document.createElement('span');
    formatTag.className = 'job-tag';
    formatTag.textContent = `${(job.format || 'MP4').toUpperCase()}${job.quality ? ` · ${job.quality}` : ''}`;

    const statusTag = document.createElement('span');
    statusTag.className = 'job-tag';
    if (job.status === 'ready') {
      statusTag.classList.add('ready');
      statusTag.textContent = job.fileSize ? `Listo (${job.fileSize})` : 'Listo';
    } else if (job.status === 'error') {
      statusTag.classList.add('error');
      statusTag.textContent = 'Error';
    } else if (job.status === 'cancelled') {
      statusTag.textContent = 'Cancelado';
    } else if (job.status === 'expired') {
      statusTag.textContent = 'Expirado';
    } else {
      statusTag.classList.add('active');
      statusTag.textContent = `${Math.round(job.percent || 0)}%`;
    }

    badges.append(formatTag, statusTag);
    top.append(titleEl, badges);

    const stage = document.createElement('p');
    stage.className = 'job-stage';
    if (job.status === 'error') {
      stage.textContent = job.error || 'Error procesando la descarga.';
    } else if (job.status === 'ready') {
      stage.textContent = job.fileName || 'Archivo listo para descargar.';
    } else {
      stage.textContent = job.stageMessage || 'Procesando...';
    }

    card.append(top, stage);

    if (ACTIVE_STATUSES.has(job.status)) {
      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${Math.min(100, Math.max(0, Math.round(job.percent || 0)))}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    const footer = document.createElement('div');
    footer.className = 'job-footer';

    const metrics = document.createElement('span');
    if (ACTIVE_STATUSES.has(job.status)) {
      metrics.textContent = `Vel: ${job.speed || '--'} · ETA: ${job.eta || '--'}`;
    } else if (job.createdAt) {
      metrics.textContent = new Date(job.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    footer.appendChild(metrics);

    if (ACTIVE_STATUSES.has(job.status)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-cancel';
      cancelBtn.textContent = 'Cancelar';
      cancelBtn.addEventListener('click', () => cancelJob(job.id));
      footer.appendChild(cancelBtn);
    } else if (job.status === 'ready' && job.downloadUrl) {
      const dlLink = document.createElement('a');
      dlLink.className = 'btn-download-link';
      dlLink.href = buildUrlWithToken(job.downloadUrl);
      dlLink.download = job.fileName || '';
      dlLink.textContent = 'Descargar archivo';
      footer.appendChild(dlLink);
    }

    card.appendChild(footer);
    return card;
  });

  jobsList.replaceChildren(...cards);
}

async function cancelJob(jobId) {
  try {
    await apiFetch(`/api/cancel/${jobId}`, { method: 'POST' });
    await loadHistory();
  } catch (err) {
    showBanner(`No se pudo cancelar: ${err.message}`, 'error');
  }
}

async function loadHistory() {
  try {
    const res = await apiFetch('/api/history', { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const history = await res.json();

    for (const item of history) {
      const prev = jobsMap.get(item.id);
      jobsMap.set(item.id, { ...(prev || {}), ...item });
      if (ACTIVE_STATUSES.has(item.status)) {
        subscribeJobProgress(item.id);
      }
    }
    renderJobsList();
  } catch {
    // Ignore transient poll errors
  }
}

// -------------------------------------------------------------
// Submit Download(s)
// -------------------------------------------------------------
async function handleFormSubmit(event) {
  event.preventDefault();
  const urls = parseUrls(urlsInput.value);

  if (urls.length === 0) {
    urlsInput.setCustomValidity('Ingresa al menos un enlace válido.');
    urlsInput.reportValidity();
    urlsInput.focus();
    return;
  }
  urlsInput.setCustomValidity('');

  const type = getSelectedType();
  const format = type === 'video' ? videoFormat.value : audioFormat.value;
  const quality = type === 'video' ? videoQuality.value : audioBitrate.value;

  submitBtn.disabled = true;
  submitBtnText.textContent = urls.length > 1 ? `Encolando ${urls.length} enlaces...` : 'Iniciando descarga...';
  showBanner('', 'info');

  let started = 0;
  const errors = [];

  try {
    for (const url of urls) {
      const title =
        urls.length === 1 && currentAnalyzedInfo && currentAnalyzedInfo.url?.trim() === url
          ? currentAnalyzedInfo.title
          : undefined;

      const res = await apiFetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, type, format, quality, title })
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        errors.push(`${url}: ${data.error || `HTTP ${res.status}`}`);
        continue;
      }

      started += 1;
      jobsMap.set(data.jobId, {
        id: data.jobId,
        title: data.title || url,
        type,
        format: data.format,
        quality: data.quality,
        status: 'queued',
        percent: 0,
        speed: '--',
        eta: '--',
        stageMessage: 'En cola...',
        createdAt: Date.now()
      });
      subscribeJobProgress(data.jobId);
    }

    renderJobsList();

    if (started > 0 && errors.length === 0) {
      showBanner(
        started === 1 ? 'Descarga iniciada correctamente.' : `${started} descargas iniciadas correctamente.`,
        'success'
      );
      urlsInput.value = '';
      currentAnalyzedInfo = null;
      previewCard.hidden = true;
      updateUrlCounter();
    } else if (errors.length > 0) {
      showBanner(`Errores: ${errors.join(' | ')}`, 'error');
    }
  } catch (err) {
    showBanner(`Error de conexión: ${err.message}`, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtnText.textContent = 'Iniciar descarga';
  }
}

// -------------------------------------------------------------
// Event Listeners & Init
// -------------------------------------------------------------
function setupListeners() {
  downloadForm.addEventListener('submit', handleFormSubmit);

  downloadForm.querySelectorAll('input[name="downloadType"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const isVideo = getSelectedType() === 'video';
      videoOptions.hidden = !isVideo;
      audioOptions.hidden = isVideo;
    });
  });

  urlsInput.addEventListener('input', () => {
    urlsInput.setCustomValidity('');
    updateUrlCounter();
  });

  urlsInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      downloadForm.requestSubmit();
    }
  });

  pasteBtn.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        urlsInput.value = urlsInput.value.trim() ? `${urlsInput.value.trim()}\n${text.trim()}` : text.trim();
        updateUrlCounter();
        showBanner('', 'info');
      }
    } catch {
      showBanner('No se pudo leer el portapapeles automáticamente. Pega manualmente con Ctrl+V.', 'error');
      urlsInput.focus();
    }
  });

  analyzeBtn.addEventListener('click', analyzeSingleUrl);

  clearBtn.addEventListener('click', () => {
    urlsInput.value = '';
    currentAnalyzedInfo = null;
    previewCard.hidden = true;
    showBanner('', 'info');
    updateUrlCounter();
    urlsInput.focus();
  });

  refreshJobsBtn.addEventListener('click', async () => {
    await checkServerHealth();
    await loadHistory();
  });

  toggleTokenBtn.addEventListener('click', () => {
    const isPassword = tokenInput.type === 'password';
    tokenInput.type = isPassword ? 'text' : 'password';
    toggleTokenBtn.setAttribute('aria-pressed', String(isPassword));
    toggleTokenBtn.textContent = isPassword ? 'Ocultar' : 'Mostrar';
  });

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = tokenInput.value.trim();
    if (!candidate) return;
    try {
      await verifyAndSaveToken(candidate);
      tokenInput.value = '';
      authError.hidden = true;
    } catch (err) {
      authError.textContent = err.message;
      authError.hidden = false;
    }
  });

  authLogoutBtn.addEventListener('click', () => {
    authToken = '';
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    authLogoutBtn.hidden = true;
    openAuthDialog('');
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  setupListeners();
  updateUrlCounter();

  const health = await checkServerHealth();
  if (health?.authRequired && !authToken) {
    openAuthDialog('');
    return;
  }
  await loadHistory();
});
