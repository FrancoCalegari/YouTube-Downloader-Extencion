/**
 * YouTube Downloader & Converter Pro - Background Service Worker
 * Manifest V3 compliant (ephemeral, state persisted in chrome.storage.local)
 * Handles backend communication, download streams, badges, and Chrome downloads API.
 */

const DEFAULT_SETTINGS = {
  serverUrl: 'http://localhost:23458',
  preferredType: 'video',
  preferredVideoQuality: 'best',
  preferredVideoFormat: 'mp4',
  preferredAudioFormat: 'mp3',
  preferredAudioBitrate: '192k',
  autoSave: true
};

const CLEAR_BADGE_ALARM = 'ytdl-clear-badge';
const TERMINAL_STATUSES = new Set(['ready', 'error', 'cancelled', 'expired']);

const LEGACY_PORT_3000_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):3000\/?$/i;

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  if (!merged.serverUrl || LEGACY_PORT_3000_RE.test(merged.serverUrl)) {
    merged.serverUrl = DEFAULT_SETTINGS.serverUrl;
    if (settings && LEGACY_PORT_3000_RE.test(settings.serverUrl || '')) {
      await chrome.storage.local.set({ settings: merged });
    }
  }
  return merged;
}

async function saveActiveJob(jobState) {
  await chrome.storage.local.set({ activeJob: jobState });
}

// Initialize / migrate settings on install or reload
chrome.runtime.onInstalled.addListener(async (details) => {
  const current = await chrome.storage.local.get('settings');
  if (!current.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  } else {
    await getSettings(); // Migrates legacy port 3000 -> 23458
  }
  console.log('YouTube Downloader extension installed/updated:', details.reason);
});

// Clear badge via MV3 alarms (survives service worker suspension)
if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === CLEAR_BADGE_ALARM) {
      await chrome.action.setBadgeText({ text: '' });
    }
  });
}

async function scheduleBadgeClear() {
  if (!chrome.alarms) return;
  await chrome.alarms.clear(CLEAR_BADGE_ALARM);
  chrome.alarms.create(CLEAR_BADGE_ALARM, { delayInMinutes: 0.5 });
}

// Update badge helper
async function setBadge(text, color = '#FF0033') {
  if (chrome.alarms) {
    await chrome.alarms.clear(CLEAR_BADGE_ALARM);
  }
  await chrome.action.setBadgeText({ text: text || '' });
  if (color) {
    await chrome.action.setBadgeBackgroundColor({ color });
  }
}

async function resolveWorkingServerUrl(preferredUrl) {
  const candidates = new Set([preferredUrl]);
  if (preferredUrl.includes('localhost')) {
    candidates.add(preferredUrl.replace('localhost', '127.0.0.1'));
  } else if (preferredUrl.includes('127.0.0.1')) {
    candidates.add(preferredUrl.replace('127.0.0.1', 'localhost'));
  }
  candidates.add(DEFAULT_SETTINGS.serverUrl);
  candidates.add('http://127.0.0.1:23458');

  for (const candidate of candidates) {
    try {
      const res = await fetch(`${candidate}/api/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(2500)
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        return { online: true, url: candidate, data };
      }
    } catch {
      // Try next candidate
    }
  }
  return { online: false, url: preferredUrl, data: null };
}

// Show notification helper
function showNotification(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
    title: title || 'Multi Downloader (YT, IG & Facebook)',
    message: message || '',
    priority: 2
  });
}

// Stream and track job progress from backend
async function trackJobSSE(jobId, tabId, meta, serverUrl) {
  try {
    const response = await fetch(`${serverUrl}/api/progress/${jobId}`);
    if (!response.ok || !response.body) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    const processChunk = async (block) => {
      const lines = block.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue; // Ignore keepalive comments
        if (trimmed.startsWith('data:')) {
          try {
            const data = JSON.parse(trimmed.replace(/^data:\s*/, ''));
            await handleJobProgressUpdate(data, tabId, meta, serverUrl);
            if (TERMINAL_STATUSES.has(data.status)) {
              return true;
            }
          } catch (e) {
            console.error('SSE parse error in service worker:', e);
          }
        }
      }
      return false;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        if (buffer.trim()) {
          await processChunk(buffer);
        }
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() || '';

      for (const part of parts) {
        const isTerminal = await processChunk(part);
        if (isTerminal) return;
      }
    }
  } catch (err) {
    console.error('SSE tracking failed in service worker:', err);
  }
}

function triggerChromeDownload(downloadUrl, fileName, saveAs = false) {
  chrome.downloads.download({
    url: downloadUrl,
    filename: fileName,
    saveAs: Boolean(saveAs)
  }, () => {
    if (chrome.runtime.lastError) {
      console.warn('chrome.downloads.download error:', chrome.runtime.lastError.message);
      if (!saveAs) {
        chrome.downloads.download({ url: downloadUrl, filename: fileName, saveAs: true });
      }
    }
  });
}

async function handleJobProgressUpdate(data, tabId, meta, serverUrl) {
  const pct = Math.round(data.percent || 0);
  const isReady = data.status === 'ready';

  await saveActiveJob({
    ...data,
    type: meta.type || 'video',
    format: meta.format || 'mp4',
    title: meta.title || data.fileName || 'Descarga',
    saveAs: Boolean(meta.saveAs),
    autoSaved: isReady,
    updatedAt: Date.now()
  });

  // Notify sender tab (content script) if available
  if (tabId) {
    chrome.tabs.sendMessage(tabId, {
      type: 'DOWNLOAD_JOB_UPDATE',
      data
    }).catch(() => {});
  }

  // Broadcast to popup (if open)
  chrome.runtime.sendMessage({
    type: 'DOWNLOAD_JOB_UPDATE',
    data
  }).catch(() => {});

  if (data.status === 'downloading') {
    await setBadge(`${pct}%`, meta.type === 'audio' ? '#8b5cf6' : '#FF0033');
  } else if (data.status === 'converting') {
    await setBadge('CONV', '#7928CA');
  } else if (isReady) {
    await setBadge('✓', '#10B981');
    const downloadUrl = `${serverUrl}${data.downloadUrl}`;
    const fileName = data.fileName || `${meta.title || 'media'}.${meta.format || 'mp4'}`;

    showNotification(
      '¡Descarga Completada!',
      `"${fileName}" está listo y guardándose en tu equipo.`
    );

    triggerChromeDownload(downloadUrl, fileName, meta.saveAs);
    await scheduleBadgeClear();
  } else if (data.status === 'error') {
    await setBadge('!', '#EF4444');
    showNotification('Error en la descarga', data.error || 'Ocurrió un error inesperado al procesar.');
    await scheduleBadgeClear();
  } else if (data.status === 'cancelled' || data.status === 'expired') {
    await setBadge('');
  }
}

// Message handler for communication between popup / content script and service worker
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      const settings = await getSettings();
      const serverUrl = settings.serverUrl || DEFAULT_SETTINGS.serverUrl;

      switch (message.type) {
        case 'CHECK_BACKEND': {
          const check = await resolveWorkingServerUrl(serverUrl);
          if (check.online) {
            sendResponse({ success: true, online: true, data: check.data, serverUrl: check.url });
          } else {
            sendResponse({ success: false, online: false });
          }
          break;
        }

        case 'START_BACKEND_DOWNLOAD': {
          try {
            const payload = message.payload || {};
            const res = await fetch(`${serverUrl}/api/download`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                url: payload.url,
                type: payload.type,
                format: payload.format,
                quality: payload.quality,
                title: payload.title
              })
            });

            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              sendResponse({ success: false, error: errData.error || 'No se pudo iniciar la descarga en el backend' });
              break;
            }

            const { jobId } = await res.json();
            await saveActiveJob({
              jobId,
              status: 'queued',
              percent: 0,
              speed: '--',
              eta: '--',
              stageMessage: 'Iniciando descarga...',
              type: payload.type || 'video',
              format: payload.format || 'mp4',
              title: payload.title || 'Descargando...',
              saveAs: Boolean(payload.saveAs),
              autoSaved: false,
              updatedAt: Date.now()
            });

            sendResponse({ success: true, jobId });

            const tabId = sender.tab ? sender.tab.id : null;
            trackJobSSE(jobId, tabId, payload, serverUrl);
          } catch (err) {
            console.error('Error in START_BACKEND_DOWNLOAD:', err);
            sendResponse({ success: false, error: err.message });
          }
          break;
        }

        case 'CANCEL_BACKEND_DOWNLOAD': {
          try {
            const { jobId } = message;
            if (!jobId) {
              sendResponse({ success: false, error: 'Missing jobId' });
              break;
            }
            const res = await fetch(`${serverUrl}/api/cancel/${jobId}`, { method: 'POST' });
            await saveActiveJob({
              jobId,
              status: 'cancelled',
              percent: 0,
              stageMessage: 'Descarga cancelada por el usuario.',
              updatedAt: Date.now()
            });
            await setBadge('');
            sendResponse({ success: res.ok });
          } catch (err) {
            sendResponse({ success: false, error: err.message });
          }
          break;
        }

        case 'GET_ACTIVE_JOB': {
          const { activeJob = null } = await chrome.storage.local.get('activeJob');
          if (activeJob && activeJob.jobId && (!TERMINAL_STATUSES.has(activeJob.status) || activeJob.status === 'ready')) {
            try {
              const res = await fetch(`${serverUrl}/api/job/${activeJob.jobId}`, {
                signal: AbortSignal.timeout(2500)
              });
              if (res.ok) {
                const fresh = await res.json();
                const merged = { ...activeJob, ...fresh, updatedAt: Date.now() };
                if (fresh.status === 'ready' && !activeJob.autoSaved && fresh.downloadUrl) {
                  merged.autoSaved = true;
                  triggerChromeDownload(
                    `${serverUrl}${fresh.downloadUrl}`,
                    fresh.fileName || activeJob.fileName || 'media_download',
                    activeJob.saveAs
                  );
                }
                await saveActiveJob(merged);
                sendResponse({ success: true, activeJob: merged });
                break;
              } else if (res.status === 404) {
                await chrome.storage.local.remove('activeJob');
                sendResponse({ success: true, activeJob: null });
                break;
              }
            } catch {
              // Ignore sync failure, return stored snapshot
            }
          }
          sendResponse({ success: true, activeJob });
          break;
        }

        case 'CLEAR_ACTIVE_JOB': {
          await chrome.storage.local.remove('activeJob');
          sendResponse({ success: true });
          break;
        }

        case 'GET_SETTINGS': {
          sendResponse({ success: true, settings });
          break;
        }

        case 'SAVE_SETTINGS': {
          const merged = { ...settings, ...(message.settings || {}) };
          await chrome.storage.local.set({ settings: merged });
          sendResponse({ success: true, settings: merged });
          break;
        }

        case 'UPDATE_BADGE': {
          await setBadge(message.text, message.color);
          sendResponse({ success: true });
          break;
        }

        case 'NOTIFY_COMPLETED': {
          await setBadge('✓', '#10B981');
          showNotification(
            '¡Descarga Completada!',
            `"${message.fileName || 'Tu archivo'}" está listo para guardar.`
          );
          await scheduleBadgeClear();
          sendResponse({ success: true });
          break;
        }

        case 'NOTIFY_ERROR': {
          await setBadge('!', '#EF4444');
          showNotification(
            'Error en la descarga',
            message.error || 'Ocurrió un error inesperado al procesar.'
          );
          await scheduleBadgeClear();
          sendResponse({ success: true });
          break;
        }

        case 'DOWNLOAD_FILE': {
          const cleanName = (message.fileName || 'media_download')
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
            .trim();
          const downloadOptions = {
            url: message.url,
            filename: cleanName || undefined,
            saveAs: message.saveAs ?? false
          };

          chrome.downloads.download(downloadOptions, (downloadId) => {
            if (chrome.runtime.lastError) {
              console.error('Download error:', chrome.runtime.lastError);
              sendResponse({ success: false, error: chrome.runtime.lastError.message });
            } else {
              sendResponse({ success: true, downloadId });
            }
          });
          return; // Async callback handles sendResponse
        }

        default:
          sendResponse({ success: false, error: 'Unknown message type' });
      }
    } catch (err) {
      console.error('Service worker error:', err);
      sendResponse({ success: false, error: err.message });
    }
  })();

  return true; // Keep channel open for async response
});
