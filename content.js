(() => {
if (globalThis.__ztdRecordingsLoaded) return;
globalThis.__ztdRecordingsLoaded = true;
const EXTENSION_NS = 'zoomTranscriptExtension';
// Resolve capability dynamically: older open tabs may receive this dependency
// through safe reinjection after an extension reload.
const recordingCapability = new Proxy({}, { get: (_target, key) => globalThis.ZTDRecordingCapability?.[key] });
const PANEL_ID = 'ztd-panel';
const LAUNCHER_ID = 'ztd-launcher';
const SETTINGS_MODAL_ID = 'ztd-settings-modal';
const PATTERN_HELP_MODAL_ID = 'ztd-pattern-help-modal';
const ABOUT_MODAL_ID = 'ztd-about-modal';
const ROW_SELECTOR = 'tr.zoom-virtual-table__row';
const DOWNLOAD_BUTTON_SELECTOR = 'button[aria-label^="Download "]';
// Intentional inter-item pacing; readiness, response, and Retry-After waits remain separate.
const SAVE_ALL_DELAY_MS = globalThis.ZTDPacing?.INTER_ITEM_DELAY_MS || 900;
async function waitForNextRecordingStart(previousStartMs) {
  if (previousStartMs === null) return Date.now();
  if (globalThis.ZTDPacing) return await globalThis.ZTDPacing.waitForNextStart(previousStartMs, Date.now, sleep);
  const remaining = Math.max(0, SAVE_ALL_DELAY_MS - Math.max(0, Date.now() - previousStartMs));
  if (remaining > 0) await sleep(remaining);
  return Date.now();
}
const TRANSITION_TIMEOUT_MS = 30000;
let recordingWorkerActions = {};
async function executeRecordingWorker(run) {
  const stopped = () => run.stopRequested === true || saveAllController.stopRequested === true;
  if (sourceWorkerRun !== run) throw new Error('Recording worker run is no longer current.');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && !scanRows().length && !stopped()) await sleep(200);
  if (stopped()) throw new Error('Recording worker stopped before export started.');
  if (!scanRows().length) throw new Error('Recording rows were not ready before the startup deadline.');
  await boot(true);
  if (sourceWorkerRun !== run) throw new Error('Recording worker run is no longer current.');
  if (stopped()) throw new Error('Recording worker stopped before export started.');
  const action = recordingWorkerActions[run.mode === 'page' ? 'page' : 'all'];
  if (typeof action !== 'function') throw new Error('Recording export action is unavailable.');
  await action(run);
}

async function startRecordingWorker(run) {
  try { await executeRecordingWorker(run); }
  catch (error) {
    const stopped = run.stopRequested === true || saveAllController.stopRequested === true;
    await completeRecordingWorker(run, { saved: 0, skipped: 0, failed: stopped ? 0 : 1, stopped, error: stopped ? null : String(error?.message || error) });
  }
}

const {
  parseRowText,
  normalizeMeta,
  buildTargetBase,
  applyCollisionSafeFilenames,
} = globalThis.ZTDCore || {};

const {
  buildDownloadFolderPath,
  sanitizeRelativeFolder,
  scanRows: scanTranscriptRows,
  rowSignature: buildRowSignature,
  transcriptCountText: readTranscriptCount,
  getPaginationState: readPaginationState,
  waitForRowsChange: waitForPageRowsChange,
  gotoFirstPage: navigateToFirstPage,
  gotoNextPage: navigateToNextPage,
} = globalThis.ZTDPage || {};

const runtime = globalThis.ZTDRuntime?.createClient(EXTENSION_NS);
const sourceApi = globalThis.ZTDSources;

let lastRows = [];
let logLines = [];
let currentSettings = null;
let saveAllController = { running: false, stopRequested: false };
let downloadManifest = [];
let rescanTimer = null;
let currentRunId = null;
let stickyPanelMessage = null;
let currentDownloadFolderName = null;
let pendingTranscriptWaiters = [];
let transcriptResponseQueue = [];
let nextCaptureGeneration = 0;
let activeTranscriptCapture = null;
const RECORDING_CAPTURE_CONTRACT_VERIFIED = true;
let pendingRecordingMetadataScan = null;
let recordingOccurrenceBySourceId = new Map();
let recordingMetadataRefreshPromise = null;
let sourceWorkerRun = null;
let sourceRunRequested = false;
let guidedWorkspace = false;
let guidedWorkspaceStateVersion = 0;
function shouldApplyInitialGuidedTabState(versionAtRequest) { return guidedWorkspaceStateVersion === versionAtRequest; }
let guidedStatusTimer = null;
const seenRecordingWorkerRunIds = new Set();
function admitRecordingWorkerRun(payload) {
  const runId = payload?.runId;
  if (typeof runId !== 'string' || !runId) return { accepted: false, error: 'Recording worker run ID is missing.' };
  if (seenRecordingWorkerRunIds.has(runId) || sourceWorkerRun?.runId === runId) return { accepted: false, duplicate: true };
  if (sourceWorkerRun) {
    seenRecordingWorkerRunIds.add(runId);
    if (seenRecordingWorkerRunIds.size > 32) seenRecordingWorkerRunIds.delete(seenRecordingWorkerRunIds.values().next().value);
    return { accepted: false, error: 'Another recording worker run is already active.' };
  }
  seenRecordingWorkerRunIds.add(runId);
  if (seenRecordingWorkerRunIds.size > 32) seenRecordingWorkerRunIds.delete(seenRecordingWorkerRunIds.values().next().value);
  return { accepted: true, run: { ...payload, completionSent: false } };
}
async function completeRecordingWorker(run, result) {
  if (!run || run.completionSent) return;
  run.completionSent = true;
  deactivateTranscriptCapture(run.captureGeneration, run.runId);
  if (run.controlActive) {
    try { window.postMessage({ source: 'ztd-recording-worker-control', active: false }, location.origin); } catch {}
    run.controlActive = false;
  }
  try { flushPendingTranscriptWaiters(new Error('Recording worker finished before transcript capture completed.')); } catch {}
  if (run.downloadBatchAttempted) {
    try { await finishDownloadBatch({ runId: run.localRunId }); } catch {}
    run.downloadBatchAttempted = false;
  }
  try { await chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:sourceWorkerCompleted', payload: { ...result, runId: run.runId, source: 'recordings' } }); } catch {}
  if (sourceWorkerRun === run) {
    sourceWorkerRun = null;
    sourceRunRequested = false;
    saveAllController.running = false;
    try { setSaveAllRunning(false); } catch {}
  }
}

function recordingSavedOccurrenceIds(results) {
  return [...new Set((results || []).filter(result => result?.ok).map(result => typeof result.occurrenceId === 'string' ? result.occurrenceId.trim() : '').filter(Boolean))];
}

function showGuidedStatus(message, persistent = false, progress = null, stoppable = false, runId = null, stopping = false) {
  if (!guidedWorkspace) return;
  let bubble = document.getElementById('ztd-guided-status');
  if (!bubble) {
    bubble = document.createElement('section'); bubble.id = 'ztd-guided-status'; bubble.setAttribute('role', 'region'); bubble.setAttribute('aria-label', 'Transcript download progress');
    const label = document.createElement('div'); label.id = 'ztd-guided-status-message'; label.setAttribute('role', 'status'); label.setAttribute('aria-live', 'polite'); bubble.appendChild(label);
    const counts = document.createElement('div'); counts.id = 'ztd-guided-status-counts'; counts.setAttribute('aria-live', 'polite'); bubble.appendChild(counts);
    const stop = document.createElement('button'); stop.id = 'ztd-guided-stop'; stop.type = 'button'; stop.textContent = 'Stop download';
    stop.addEventListener('click', () => { if (stop.disabled) return; stop.disabled = true; stop.textContent = 'Stopping…'; label.textContent = 'Stop requested. Waiting for the current safe operation.'; chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:stopSourceRun' }).catch(() => {}); });
    bubble.appendChild(stop); document.body.appendChild(bubble);
  }
  bubble.querySelector('#ztd-guided-status-message').textContent = String(message || 'Working');
  const counts = bubble.querySelector('#ztd-guided-status-counts');
  if (progress) { const saved = Number(progress.saved) || 0, unavailable = Number(progress.skipped) || 0, duplicatesAvoided = Number(progress.duplicatesAvoided) || 0, failed = Number(progress.failed) || 0, pending = Number.isFinite(progress.pending) ? progress.pending : '—'; counts.textContent = 'Saved ' + saved + ' · unavailable ' + unavailable + ' · duplicates avoided ' + duplicatesAvoided + ' · failed ' + failed + ' · pending ' + pending; counts.hidden = false; } else { counts.hidden = true; }
  const stop = bubble.querySelector('#ztd-guided-stop'); if (runId && bubble.dataset.runId !== runId) { stop.disabled = false; stop.textContent = 'Stop download'; bubble.dataset.runId = runId; } stop.hidden = !stoppable; if (stopping) { stop.disabled = true; stop.textContent = 'Stopping…'; }
  bubble.hidden = false;
  if (guidedStatusTimer) clearTimeout(guidedStatusTimer);
  guidedStatusTimer = persistent ? null : setTimeout(() => { bubble.hidden = true; }, 4500);
};
function hideGuidedStatus() {
  if (guidedStatusTimer) clearTimeout(guidedStatusTimer); guidedStatusTimer = null;
  const bubble = document.getElementById('ztd-guided-status'); if (bubble) bubble.hidden = true;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function startCoordinatedSourceRun(mode, explicitSelected = null, totals = null, diagnosticStopAfterFirstFailure = false, explicitSettings = null, resumeCheckpoint = null, itemIds = null) {
  const selected = Array.isArray(explicitSelected) ? sourceApi.orderedExplicitSources(explicitSelected) : mode === 'page' ? ['recordings'] : sourceApi.orderedSources({ recordings: document.querySelector('#ztd-source-recordings')?.checked, myNotes: document.querySelector('#ztd-source-notes')?.checked });
  if (selected.includes('recordings') && !recordingCapability?.available) { showToast(recordingCapability?.reason || 'Recording export is unavailable.', 'warn', 8000); return { ok: false, error: recordingCapability?.reason || 'Recording export is unavailable.' }; }
  const settings = explicitSettings && typeof explicitSettings === 'object' ? explicitSettings : await getSettings();
  if (!selected.length) { showToast('Select at least one source.', 'warn'); return; }
  sourceRunRequested = true;
  saveAllController = { running: true, stopRequested: false };
  setSaveAllRunning(true);
  const activity = document.querySelector('#ztd-activity-note');
  if (activity) activity.textContent = 'Starting selected sources in an inactive worker tab.';
  const response = await chrome.runtime.sendMessage({ type: `${EXTENSION_NS}:startSourceRun`, payload: { selected, settings, totals: totals && typeof totals === 'object' ? totals : undefined, currentSource: 'recordings', mode, guidedWorkspace: guidedWorkspace === true, originUrl: location.href, scope: mode === 'page' ? { page: getPaginationState().currentPage, rowKeys: scanRows().map(row => row.key) } : itemIds ? { itemIds } : null, diagnosticStopAfterFirstFailure: diagnosticStopAfterFirstFailure === true, resumeCheckpoint: resumeCheckpoint || undefined } });
  if (!response?.ok) { sourceRunRequested = false; saveAllController.running = false; setSaveAllRunning(false); showToast(response?.error || 'Could not start the source batch.', 'error'); }
}

function showToast(message, kind = 'info', timeoutMs = 3500) {
  let toast = document.getElementById('ztd-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'ztd-toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.hidden = false;
  if (toast.__timer) clearTimeout(toast.__timer);
  toast.__timer = setTimeout(() => {
    toast.hidden = true;
  }, timeoutMs);
}

function redactDiagnosticValue(value) {
  const redact = text => String(text).replace(/https?:\/\/[^\s"\'<>]+/gi, raw => { try { const url = new URL(raw); return url.origin + url.pathname; } catch { return '[redacted-url]'; } });
  if (typeof value === 'string') return redact(value);
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactDiagnosticValue);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDiagnosticValue(item)]));
}
function safeDiagnosticUrl(value) { try { const url = new URL(value); return url.origin + url.pathname; } catch { return null; } }
function log(message, extra) {
  const safeMessage = redactDiagnosticValue(message);
  const safeExtra = redactDiagnosticValue(extra);
  const line = '[' + new Date().toLocaleTimeString() + '] ' + safeMessage + (safeExtra ? ' ' + (typeof safeExtra === 'string' ? safeExtra : JSON.stringify(safeExtra)) : '');
  logLines.unshift(line);
  logLines = logLines.slice(0, 150);
  const el = document.getElementById('ztd-log');
  if (el) el.textContent = logLines.join('\n');
  console.log('[ZTD]', safeMessage, safeExtra || '');
}

function setOutput(value) {
  const out = document.getElementById('ztd-output');
  if (!out) return;
  out.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function debugCheckpoint(message, extra) {
  log(message, extra);
  stickyPanelMessage = {
    checkpoint: message,
    ...(extra && typeof extra === 'object' ? extra : extra ? { detail: String(extra) } : {}),
  };
  setOutput(stickyPanelMessage);
}

function sampleMeta() {
  return {
    title: 'Weekly Sync',
    meetingId: '12345678901',
    dateText: 'Apr 4, 2026 9:30 AM',
  };
}

function currentPattern(modal) {
  return modal.querySelector('#ztd-settings-pattern').value || '{date} - {time} - {title}';
}

function currentDownloadSubfolder(modal) {
  return sanitizeRelativeFolder(modal.querySelector('#ztd-settings-subfolder').value || '');
}

function renderSettingsPreview(modal) {
  const settings = {
    filenamePattern: currentPattern(modal),
    includeMeetingId: modal.querySelector('#ztd-settings-include-meeting-id').checked,
  };
  modal.querySelector('#ztd-pattern-example').textContent = `${buildTargetBase(sampleMeta(), settings)}.txt`;
  modal.querySelector('#ztd-settings-folder-example').textContent = `Downloads/${buildDownloadFolderPath(currentDownloadSubfolder(modal))}`;
}

function currentDestinationPreview(settings = currentSettings) {
  return `Downloads/${buildDownloadFolderPath(settings?.downloadSubfolder || '')}`;
}

function scanRows() {
  return scanTranscriptRows({
    rowSelector: ROW_SELECTOR,
    downloadButtonSelector: DOWNLOAD_BUTTON_SELECTOR,
    parseRowText,
  });
}

// Read only the occurrence key supplied by Zoom's recording-list app model.
// Visible meta.meetingId is the recurring meeting number and is not a matcher.
function requestRecordingMetadataScan(timeoutMs = 60000) {
  if (pendingRecordingMetadataScan) return Promise.reject(new Error('A recording metadata scan is already running.'));
  const requestId = 'scan-' + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingRecordingMetadataScan?.requestId !== requestId) return;
      pendingRecordingMetadataScan = null;
      reject(new Error('Timed out waiting for the authenticated Zoom recording metadata scan.'));
    }, timeoutMs);
    pendingRecordingMetadataScan = { requestId, resolve, reject, timer };
    window.postMessage({ source: 'ztd-recording-metadata-request', action: 'scan', requestId }, location.origin);
  });
}

async function getRecordingOccurrenceId(sourceId) {
  const cached = recordingOccurrenceBySourceId.get(sourceId);
  if (cached) return cached;
  if (!recordingMetadataRefreshPromise) {
    recordingMetadataRefreshPromise = requestRecordingMetadataScan().then(result => {
      if (!Array.isArray(result?.rows) || !result.rows.length) throw new Error('Zoom returned no recording ID metadata for capture correlation.');
      recordingOccurrenceBySourceId = new Map(result.rows.map(row => [String(row.sourceId || ''), String(row.occurrenceId || '')]).filter(([key, value]) => key && value));
      return recordingOccurrenceBySourceId;
    }).finally(() => { recordingMetadataRefreshPromise = null; });
  }
  const map = await recordingMetadataRefreshPromise;
  return map.get(sourceId) || '';
}

function acceptRecordingMetadataResult(payload) {
  const pending = pendingRecordingMetadataScan;
  if (!pending || payload?.requestId !== pending.requestId) return;
  clearTimeout(pending.timer);
  pendingRecordingMetadataScan = null;
  if (payload.ok !== true || payload.exhausted !== true || !Array.isArray(payload.rows)) {
    pending.reject(new Error(payload.error || 'Zoom recording metadata scan was incomplete.'));
    return;
  }
  const rows = payload.rows.map(row => ({
    sourceId: String(row.sortKey || ''),
    occurrenceId: String(row.meetingId || ''),
    title: String(row.topic || '').trim() || 'Untitled transcript',
    date: String(row.createTime || ''),
    available: typeof row.canDownload === 'boolean' ? row.canDownload : null,
    availabilityReason: typeof row.canDownload === 'boolean' ? 'Zoom API canDownload metadata.' : 'Zoom API did not return availability.',
  }));
  if (rows.some(row => !row.sourceId || !row.occurrenceId)) {
    pending.reject(new Error('Zoom recording metadata omitted an opaque row or occurrence ID.'));
    return;
  }
  recordingOccurrenceBySourceId = new Map(rows.map(row => [row.sourceId, row.occurrenceId]));
  pending.resolve({ rows, pages: payload.pages, expectedCount: payload.expectedCount, terminalPage: payload.terminalPage });
}

function collectRows() {
  const rows = scanRows().filter(r => r.hasDownload);
  lastRows = rows;
  return rows;
}

function rowSignature(rows = scanRows()) {
  return buildRowSignature(rows);
}

function transcriptCountText() {
  return readTranscriptCount(document);
}

function getPaginationState() {
  return readPaginationState(document);
}

async function getSettings() { return await runtime.getSettings(); }
async function setSettings(settings) { return await runtime.setSettings(settings); }
async function startDownloadBatch(payload) { return await runtime.startDownloadBatch(payload); }
async function finishDownloadBatch(payload) { return await runtime.finishDownloadBatch(payload); }
async function saveTranscript(payload) { return await runtime.saveTranscript(payload); }

function installPageHook() {
  if (window.__ztdInjectedScript) return;
  window.__ztdInjectedScript = true;
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('page-hook.js');
  script.onload = () => script.remove();
  (document.head || document.documentElement).appendChild(script);
}

function deactivateTranscriptCapture(generation = activeTranscriptCapture?.generation, runId = activeTranscriptCapture?.runId) {
  if (!activeTranscriptCapture || activeTranscriptCapture.generation !== generation || activeTranscriptCapture.runId !== runId) return false;
  const captured = activeTranscriptCapture;
  captured.cancelReady?.();
  activeTranscriptCapture = null;
  if (sourceWorkerRun?.runId === captured.runId && sourceWorkerRun.captureGeneration === captured.generation) sourceWorkerRun.captureGeneration = null;
  try { window.postMessage({ source: 'ztd-recording-item-capture', active: false, generation: captured.generation, runId: captured.runId }, location.origin); } catch {}
  transcriptResponseQueue = []; return true;
}
function waitForCaptureReady(capture, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const requestId = 'capture-' + crypto.randomUUID(); let done = false;
    const finish = error => { if (done) return; done = true; clearTimeout(timer); window.removeEventListener('message', listener); capture.cancelReady = null; error ? reject(error) : resolve(); };
    const listener = event => { const p = event.data?.payload; if (event.source === window && event.data?.source === 'zoom-transcript-extension' && event.data?.type === 'capture-ready' && p?.requestId === requestId && p?.runId === capture.runId && p?.generation === capture.generation && p?.meetingId === capture.meetingId && p?.sourceId === capture.sourceId) finish(); };
    const timer = setTimeout(() => finish(new Error('Recording capture bridge did not acknowledge readiness within 3 seconds.')), timeoutMs);
    capture.cancelReady = () => finish(new Error('Recording capture readiness cancelled.')); window.addEventListener('message', listener);
    try { window.postMessage({ source: 'ztd-recording-item-capture', active: true, runId: capture.runId, generation: capture.generation, meetingId: capture.meetingId, sourceId: capture.sourceId, requestId }, location.origin); } catch (error) { finish(error); }
  });
}
function clearTranscriptResponseQueue() {
  transcriptResponseQueue = [];
}

function flushPendingTranscriptWaiters(error) {
  const waiters = pendingTranscriptWaiters.slice();
  pendingTranscriptWaiters = [];
  waiters.forEach(waiter => {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  });
}

function waitForTranscriptResponse(timeoutMs = 20000) {
  if (transcriptResponseQueue.length) {
    return Promise.resolve(transcriptResponseQueue.shift());
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve(value) {
        clearTimeout(waiter.timer);
        resolve(value);
      },
      reject(error) {
        clearTimeout(waiter.timer);
        reject(error);
      },
      timer: setTimeout(() => {
        pendingTranscriptWaiters = pendingTranscriptWaiters.filter(item => item !== waiter);
        reject(new Error('Timed out while waiting for transcript data from the Zoom page.'));
      }, timeoutMs),
    };
    pendingTranscriptWaiters.push(waiter);
  });
}

function handleTranscriptResponseMessage(event) {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== 'zoom-transcript-extension') return;
  if (data.type === 'recording-metadata-result') {
    acceptRecordingMetadataResult(data.payload);
    return;
  }
  if (data.type === 'native-download-url' && saveAllController.running && sourceWorkerRun) {
    chrome.runtime.sendMessage({ type: EXTENSION_NS + ':expectRecordingNative', payload: { url: data.payload?.url } }).catch(() => {});
    return;
  }
  if (data.type === 'hook-debug') return;
  if (data.type !== 'transcript-response') return;
  const payload = data.payload;
  const active = activeTranscriptCapture;
  const runMatches = sourceWorkerRun ? sourceWorkerRun.runId === active?.runId : String(active?.runId || '').startsWith('standalone-');
  if (!active || payload?.meetingId !== active.meetingId || payload?.sourceId !== active.sourceId || payload?.runId !== active.runId || payload?.generation !== active.generation || !runMatches || !saveAllController.running) return;
  if (!payload?.text || payload.text.length < 10) return;
  if (pendingTranscriptWaiters.length) {
    pendingTranscriptWaiters.shift().resolve(payload);
    return;
  }
  transcriptResponseQueue.push(payload);
  transcriptResponseQueue = transcriptResponseQueue.slice(-5);
}

function ensureLauncher() {
  let launcher = document.getElementById(LAUNCHER_ID);
  if (!launcher) {
    launcher = document.createElement('button');
    launcher.id = LAUNCHER_ID;
    launcher.type = 'button';
    launcher.textContent = 'Zoom Downloader';
    launcher.addEventListener('click', () => boot(true));
    document.body.appendChild(launcher);
  }
  launcher.style.display = guidedWorkspace || document.getElementById(PANEL_ID) ? 'none' : 'block';
}

function getPanelStats(rows) {
  const totalText = transcriptCountText();
  const total = Number(totalText) || 0;
  const downloadable = rows.length;
  const visibleParsed = scanRows();
  const unavailable = Math.max(0, visibleParsed.length - downloadable);
  const percent = total ? Math.max(0, Math.min(100, Math.round((downloadable / total) * 100))) : 0;
  return {
    total,
    totalText,
    downloadable,
    unavailable,
    percent,
  };
}

function setStatus(rows) {
  const stats = getPanelStats(rows);
  const statusMain = document.getElementById('ztd-status-main');
  const statusSecondary = document.getElementById('ztd-status-secondary');

  if (statusMain) statusMain.textContent = stats.total ? `${stats.downloadable} of ${stats.total} ready` : `${stats.downloadable} ready`;
  if (statusSecondary) {
    statusSecondary.textContent = stats.unavailable
      ? `${stats.unavailable} unavailable on this page`
      : 'All visible transcripts on this page are ready to save';
  }
}

function applyDebugVisibility() {
  const enabled = !!document.getElementById('ztd-debug-toggle')?.checked;
  const wrap = document.getElementById('ztd-debug-wrap');
  if (wrap) wrap.hidden = !enabled;
}

function setSaveAllRunning(isRunning) {
  const saveAll = document.getElementById('ztd-save-all');
  const savePage = document.getElementById('ztd-save-page');
  const stop = document.getElementById('ztd-stop-save-all');
  if (saveAll) saveAll.disabled = isRunning || !recordingCapability?.available;
  if (savePage) savePage.disabled = isRunning || !recordingCapability?.available;
  if (stop) {
    stop.disabled = !isRunning;
    stop.classList.toggle('ztd-active', isRunning);
  }
}

function updatePanelSummary() {
  const out = document.getElementById('ztd-output');
  const destination = document.getElementById('ztd-destination');
  const activity = document.getElementById('ztd-activity-note');
  if (destination && currentSettings) {
    destination.textContent = currentDestinationPreview();
  }
  if (!out || !currentSettings) return;
  if (stickyPanelMessage) {
    const message = typeof stickyPanelMessage === 'string'
      ? stickyPanelMessage
      : [stickyPanelMessage.message, stickyPanelMessage.detail].filter(Boolean).join('\n');
    if (activity) activity.textContent = message;
    out.textContent = message;
    return;
  }
  const pagination = getPaginationState();
  const visibleParsed = scanRows();
  const unavailableVisible = Math.max(0, visibleParsed.length - lastRows.length);
  const summaryLines = [
    `Viewing page ${pagination.currentPage} of ${pagination.totalPages}.`,
    `${lastRows.length} downloadable row${lastRows.length === 1 ? '' : 's'} detected on this page.`,
    unavailableVisible ? `${unavailableVisible} row${unavailableVisible === 1 ? '' : 's'} currently unavailable.` : 'No unavailable rows detected on this page.',
    `Saved ${downloadManifest.length} transcript${downloadManifest.length === 1 ? '' : 's'} in this session.`,
    `Meeting ID in filenames: ${currentSettings.includeMeetingId ? 'On' : 'Off'}.`,
  ];
  const detail = {
    url: location.href,
    visibleRows: lastRows.length,
    visibleUnavailableRows: unavailableVisible,
    totalAvailable: transcriptCountText(),
    currentPage: pagination.currentPage,
    totalPages: pagination.totalPages,
    includeMeetingId: !!currentSettings.includeMeetingId,
    savedEntriesTracked: downloadManifest.length,
    perItemDelayMs: SAVE_ALL_DELAY_MS,
    note: 'V2 plans filenames across all pages first, then captures transcript text and saves each file directly with its final name.'
  };
  if (activity) activity.textContent = summaryLines.join(' ');
  out.textContent = `${summaryLines.join('\n')}\n\n${JSON.stringify(detail, null, 2)}`;
}

function scheduleRescan() {
  if (rescanTimer) clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => {
    const rows = collectRows();
    setStatus(rows);
    updatePanelSummary();
  }, 250);
}

async function waitForRowsChange(previousSignature, timeoutMs = TRANSITION_TIMEOUT_MS) {
  return await waitForPageRowsChange({
    previousSignature,
    timeoutMs,
    sleep,
    scanRows,
    rowSignature,
  });
}

function ensurePatternHelpModal() {
  let modal = document.getElementById(PATTERN_HELP_MODAL_ID);
  if (!modal) {
    modal = document.createElement('div');
    modal.id = PATTERN_HELP_MODAL_ID;
    modal.hidden = true;
    modal.innerHTML = `
      <div id="ztd-pattern-help-card">
        <div class="ztd-help-actions">
          <strong>Filename Pattern Help</strong>
          <button type="button" class="ztd-secondary" id="ztd-pattern-help-close">Close</button>
        </div>
        <table>
          <thead><tr><th>Token</th><th>Meaning</th><th>Example</th></tr></thead>
          <tbody>
            <tr><td>{date}</td><td>Meeting date in YYYY-MM-DD</td><td>2026-04-04</td></tr>
            <tr><td>{time}</td><td>Meeting time in HHMM</td><td>0930</td></tr>
            <tr><td>{title}</td><td>Sanitized meeting title</td><td>Weekly Sync</td></tr>
            <tr><td>{meetingId}</td><td>Zoom meeting ID</td><td>12345678901</td></tr>
          </tbody>
        </table>
        <div id="ztd-pattern-help-output"></div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#ztd-pattern-help-close').addEventListener('click', () => { modal.hidden = true; });
    modal.addEventListener('click', event => { if (event.target === modal) modal.hidden = true; });
  }
  return modal;
}

function ensureAboutModal() {
  let modal = document.getElementById(ABOUT_MODAL_ID);
  if (!modal) {
    modal = document.createElement('div');
    modal.id = ABOUT_MODAL_ID;
    modal.hidden = true;
    modal.innerHTML = `
      <div id="ztd-about-card">
        <div class="ztd-help-actions">
          <strong>Help & About</strong>
          <button type="button" class="ztd-secondary" id="ztd-about-close">Close</button>
        </div>
        <div class="ztd-about-body">
          <p>Created by Blake Stover</p>
          <p><a href="mailto:bstover@gmail.com">bstover@gmail.com</a></p>
          <p><a href="https://github.com/outsidethebounds/Zoom_Transcript_Downloader" target="_blank" rel="noopener noreferrer">GitHub Repository</a></p>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#ztd-about-close').addEventListener('click', () => { modal.hidden = true; });
    modal.addEventListener('click', event => { if (event.target === modal) modal.hidden = true; });
  }
  return modal;
}

function ensureSettingsModal() {
  let modal = document.getElementById(SETTINGS_MODAL_ID);
  if (!modal) {
    modal = document.createElement('div');
    modal.id = SETTINGS_MODAL_ID;
    modal.hidden = true;
    modal.innerHTML = `
      <div id="ztd-settings-card">
        <div class="ztd-settings-header">
          <div class="ztd-settings-hero">
            <div class="ztd-settings-eyebrow">Preferences</div>
            <strong>Save settings</strong>
            <p class="ztd-settings-subtitle">Choose how transcript files are named and where they land inside your Downloads folder.</p>
          </div>
          <button type="button" class="ztd-secondary" id="ztd-settings-close">Close</button>
        </div>
        <div class="ztd-settings-layout">
          <section class="ztd-settings-section">
            <div class="ztd-settings-section-head">
              <div>
                <div class="ztd-settings-section-title">Filename pattern</div>
                <div class="ztd-settings-note">Use tokens to keep transcript filenames readable and consistent.</div>
              </div>
              <button type="button" class="ztd-secondary ztd-help-chip" id="ztd-pattern-help">Pattern help</button>
            </div>
            <label class="ztd-field">
              <span class="ztd-field-label">Pattern</span>
              <input type="text" id="ztd-settings-pattern" />
            </label>
            <div class="ztd-preset-row" aria-label="Suggested filename patterns">
              <button type="button" class="ztd-secondary ztd-preset-chip" data-pattern="{date} - {time} - {title}">Meeting default</button>
              <button type="button" class="ztd-secondary ztd-preset-chip" data-pattern="{date} - {title}">Compact</button>
              <button type="button" class="ztd-secondary ztd-preset-chip" data-pattern="{date} - {time} - {title} - {meetingId}">With ID</button>
            </div>
            <div class="ztd-preview-card">
              <div class="ztd-preview-label">Example filename</div>
              <code id="ztd-pattern-example"></code>
            </div>
          </section>
          <section class="ztd-settings-section">
            <div class="ztd-settings-section-head">
              <div>
                <div class="ztd-settings-section-title">Save destination</div>
                <div class="ztd-settings-note">The extension saves inside your browser's normal Downloads location, then adds an optional subfolder.</div>
              </div>
            </div>
            <div class="ztd-destination-root">
              <span class="ztd-root-pill">Browser root</span>
              <strong>Downloads</strong>
            </div>
            <label class="ztd-field">
              <span class="ztd-field-label">Folder inside Downloads</span>
              <input type="text" id="ztd-settings-subfolder" placeholder="Optional, for example Work/Zoom" />
            </label>
            <div class="ztd-settings-callout">
              Browser extensions cannot save outside the browser's configured Downloads folder. This field only adds a subfolder underneath it.
            </div>
            <div class="ztd-preview-card">
              <div class="ztd-preview-label">Files will save to</div>
              <code id="ztd-settings-folder-example"></code>
            </div>
          </section>
          <section class="ztd-settings-section">
            <div class="ztd-settings-section-head">
              <div>
                <div class="ztd-settings-section-title">Filename safety</div>
                <div class="ztd-settings-note">Add extra uniqueness when meeting titles repeat.</div>
              </div>
            </div>
            <div class="ztd-toggle-card">
              <label class="ztd-checkbox-row">
                <input type="checkbox" id="ztd-settings-include-meeting-id" />
                <span>
                  <strong>Include meeting ID in every filename</strong>
                  <span class="ztd-settings-note">Useful when similar meeting titles might otherwise collide.</span>
                </span>
              </label>
            </div>
          </section>
        </div>
        <div class="ztd-settings-footer">
          <button type="button" class="ztd-secondary" id="ztd-settings-cancel">Cancel</button>
          <div id="ztd-settings-save-status" class="ztd-settings-note" hidden></div>
          <button type="button" id="ztd-settings-save">Save settings</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#ztd-settings-close').addEventListener('click', () => { modal.hidden = true; });
    modal.querySelector('#ztd-settings-cancel').addEventListener('click', () => { modal.hidden = true; });
    modal.addEventListener('click', event => { if (event.target === modal) modal.hidden = true; });
    modal.querySelector('#ztd-pattern-help').addEventListener('click', () => {
      const help = ensurePatternHelpModal();
      const pattern = currentPattern(modal);
      const example = `${buildTargetBase(sampleMeta(), { filenamePattern: pattern, includeMeetingId: modal.querySelector('#ztd-settings-include-meeting-id').checked })}.txt`;
      help.querySelector('#ztd-pattern-help-output').innerHTML = `
        <p><strong>Current pattern:</strong> <code>${escapeHtml(pattern)}</code></p>
        <p><strong>Example:</strong> <code>${escapeHtml(example)}</code></p>
        <p><strong>Try these:</strong></p>
        <ul>
          <li><code>{date} - {time} - {title}</code></li>
          <li><code>{date} - {title}</code></li>
          <li><code>{date} - {time} - {title} - {meetingId}</code></li>
        </ul>
      `;
      help.hidden = false;
    });
    modal.querySelectorAll('.ztd-preset-chip').forEach(button => {
      button.addEventListener('click', () => {
        const pattern = button.dataset.pattern || '';
        modal.querySelector('#ztd-settings-pattern').value = pattern;
        if (pattern.includes('{meetingId}')) modal.querySelector('#ztd-settings-include-meeting-id').checked = true;
        renderSettingsPreview(modal);
      });
    });
    modal.querySelector('#ztd-settings-pattern').addEventListener('input', () => { if (currentPattern(modal).includes('{meetingId}')) modal.querySelector('#ztd-settings-include-meeting-id').checked = true; renderSettingsPreview(modal); });
    modal.querySelector('#ztd-settings-subfolder').addEventListener('input', () => renderSettingsPreview(modal));
    modal.querySelector('#ztd-settings-include-meeting-id').addEventListener('change', () => { if (!modal.querySelector('#ztd-settings-include-meeting-id').checked) modal.querySelector('#ztd-settings-pattern').value = globalThis.ZTDCore.withoutOptionalToken(currentPattern(modal), 'meetingId'); renderSettingsPreview(modal); });
    modal.querySelector('#ztd-settings-save').addEventListener('click', async () => {
      const settings = {
        filenamePattern: modal.querySelector('#ztd-settings-include-meeting-id').checked ? currentPattern(modal) : globalThis.ZTDCore.withoutOptionalToken(currentPattern(modal), 'meetingId'),
        downloadSubfolder: currentDownloadSubfolder(modal),
        includeMeetingId: modal.querySelector('#ztd-settings-include-meeting-id').checked,
      };
      await setSettings(settings);
      currentSettings = { ...(currentSettings || {}), ...settings };
      const status = modal.querySelector('#ztd-settings-save-status');
      status.hidden = false;
      status.textContent = `Saved. Future transcript files will use this pattern and save to Downloads/${buildDownloadFolderPath(settings.downloadSubfolder)}.`;
      updatePanelSummary();
      log('Settings updated', settings);
    });
  }
  return modal;
}

async function populateSettingsModal() {
  const modal = ensureSettingsModal();
  const settings = await getSettings();
  modal.querySelector('#ztd-settings-pattern').value = settings.filenamePattern || '';
  modal.querySelector('#ztd-settings-subfolder').value = settings.downloadSubfolder || '';
  modal.querySelector('#ztd-settings-include-meeting-id').checked = !!settings.includeMeetingId;
  renderSettingsPreview(modal);
  modal.querySelector('#ztd-settings-save-status').hidden = true;
  modal.querySelector('#ztd-settings-save-status').textContent = '';
  return modal;
}

function buildPlannedEntry(item, settings, page) {
  return {
    runId: currentRunId,
    title: item.meta.title,
    meetingId: item.meta.meetingId,
    dateText: item.meta.dateText,
    page,
    rowKey: item.key,
    targetBase: buildTargetBase(item.meta, settings),
    ...normalizeMeta(item.meta),
  };
}

function rowsMatchPlan(currentRows, plannedEntries) {
  if (currentRows.length !== plannedEntries.length) return false;
  return currentRows.every((row, index) => {
    const planned = plannedEntries[index];
    return !!planned
      && row.key === planned.rowKey
      && row.meta?.meetingId === planned.meetingId
      && row.meta?.dateText === planned.dateText
      && row.meta?.title === planned.title;
  });
}

function recordingProgressSnapshot(workerRun, results, skippedUnavailable) {
  const saved = results.filter(result => result?.ok).length;
  const failed = results.filter(result => result?.ok === false).length;
  const savedOccurrenceIds = workerRun.settings?.avoidDuplicateMeetings === false ? [] : recordingSavedOccurrenceIds(results);
  const total = workerRun.total;
  const pending = Number.isFinite(total) ? Math.max(0, total - saved - skippedUnavailable - failed) : null;
  return { saved, skipped: skippedUnavailable, duplicatesAvoided: 0, failed, pending, total, savedOccurrenceIds };
}

async function collectDownloadPlan(settings, workerRun = sourceWorkerRun) {
  const plannedEntries = [];
  const visitedSignatures = new Set();
  let pagesVisited = 0;
  let skippedUnavailable = 0;
  let pageNumber = 1;
  const requested = workerRun?.scope?.itemIds?.recordings;
  const wanted = requested && new Set(requested);
  const found = new Set();

  while (true) {
    if (saveAllController.stopRequested) {
      return { ok: false, stopped: true, error: 'Stopped during planning.' };
    }
    const allRowsNow = scanRows();
    const scoped = wanted ? allRowsNow.filter(r => wanted.has(r.key)) : allRowsNow;
    for (const row of scoped) {
      if (wanted && found.has(row.key)) return {ok:false,error:'Duplicate recording ID. Scan again.'};
      found.add(row.key);
    }
    const rowsNow = scoped.filter(r => r.hasDownload);
    const unavailableNow = scoped.length - rowsNow.length;
    const signature = rowSignature(allRowsNow);
    const pagination = getPaginationState();

    if (!allRowsNow.length) {
      return { ok: false, error: 'No transcript rows were found while planning the download pass.', page: pageNumber };
    }
    if (visitedSignatures.has(signature)) {
      return { ok: false, error: 'Detected duplicate page signature while planning downloads. Aborting to avoid looping.', pagesVisited, skippedUnavailable };
    }

    visitedSignatures.add(signature);
    pagesVisited += 1;
    skippedUnavailable += unavailableNow;
    rowsNow.forEach(row => plannedEntries.push(buildPlannedEntry(row, settings, pageNumber)));

    log('Planned page', {
      page: pageNumber,
      totalPages: pagination.totalPages,
      downloadableRows: rowsNow.length,
      unavailableRows: unavailableNow,
      plannedEntries: plannedEntries.length,
    });

    if (workerRun?.testLimit && plannedEntries.length >= workerRun.testLimit) break;
    const moved = await gotoNextPage();
    if (!moved.ok) {
      if (moved.reason !== 'no-next-page') return { ok:false, error:'Recording planning interrupted on page ' + pageNumber + '. Check Zoom and retry.' };
      if (wanted && (!wanted.size || found.size !== wanted.size)) return {ok:false,error:'Selected recordings changed. Scan again.'};
      if (!workerRun?.testLimit && workerRun?.total > 0 && plannedEntries.length + skippedUnavailable !== workerRun.total)
        return { ok:false, error:'Recording inventory changed or rows were not recognized. Scan again.' };
      break;
    }
    await sleep(800);
    pageNumber += 1;
  }

  return {
    ok: true,
    entries: applyCollisionSafeFilenames(plannedEntries, settings),
    pagesVisited,
    skippedUnavailable,
  };
}

let guidedRecordingScanStopped = false;
async function scanGuidedRecordingInventory() {
  guidedRecordingScanStopped = false;
  if (/login|signin|sign-in|sso/i.test(location.pathname) || document.querySelector('input[type="password"]')) return { ok: false, needsUserAction: true, error: 'Zoom sign-in is required before recording metadata can be scanned.' };
  const search = document.querySelector('input[placeholder="Search by topic or meeting ID"]');
  const period = document.querySelector('[role="combobox"][aria-label="Select a period of time"]');
  if (!search || !period) return { ok: false, error: 'Could not verify Zoom search/date controls; scan is incomplete.' };
  if ((search.value || '').trim()) return { ok: false, error: 'Clear the Zoom search filter to scan the complete recordings list.' };
  const getPeriod = () => document.querySelector('[role="combobox"][aria-label="Select a period of time"]');
  function cleared() {
    const field = getPeriod();
    if (!field || field.getAttribute?.('aria-busy') === 'true') return false;
    const label = (field.innerText || '').replace(/\s+/g,'');
    return /^from[-–—]to$/i.test(label) || (field.classList?.contains('is-placeholder') && !/[0-9]/.test(label));
  }
  function clearControl(field) {
    const dialog = document.getElementById?.(field.getAttribute?.('aria-controls') || '');
    const related = [...document.querySelectorAll('[role="dialog"]')].filter(d =>
      d.querySelector('[role="grid"],[class*="calendar"],[class*="date-picker"]') || /date|period/i.test(d.getAttribute('aria-label') || ''));
    const roots = [field, field.parentElement, dialog, ...related].filter(Boolean);
    if (!field.parentElement || !document.querySelector('[role="dialog"]')) roots.push(document);
    for (const root of roots) {
      const controls = [...root.querySelectorAll('button,[role="button"]')].filter(button => {
        const label = (button.getAttribute('aria-label') || button.getAttribute('title') || button.innerText || '').trim();
        const specific = /^clear (?:date(?: range)?|selection|dates)$/i.test(label);
        if (root === document && field.parentElement && !button.closest?.('[class*="date"],[class*="calendar"]')) return false;
        return (specific || (root !== document && (root === dialog || root === field.parentElement) && /^clear$/i.test(label)))
          && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getClientRects().length;
      });
      if (controls.length) return controls.length === 1 ? controls[0] : null;
    }
    return null;
  }
  for (let attempt=0; attempt<2 && !cleared(); attempt++) {
    const field = getPeriod();
    if (!field) { await sleep(300); continue; }
    // Zoom mounts the clear button on mouse entry, not in the calendar.
    const picker = field.closest?.('.zoom-date-picker');
    if (picker) {
      for (const target of new Set([picker,field.parentElement,field])) {
        for (const type of ['mouseover','mouseenter','mousemove'])
          target.dispatchEvent(new MouseEvent(type,{bubbles:type!=='mouseenter',view:window}));
      }
      await sleep(100);
    } else if (field.getAttribute?.('aria-expanded') !== 'true') field.click();
    let clicked = false;
    for (let tick=0; tick<45 && !cleared(); tick++) {
      if (guidedRecordingScanStopped) return {ok:false,stopped:true,error:'Scan stopped.'};
      const live = getPeriod();
      const button = !clicked && live && (picker
        ? live.closest('.zoom-date-picker')?.querySelector('button.zoom-date-picker__clear[aria-label="Clear selection"]:not([disabled]):not([aria-disabled="true"])')
        : clearControl(live));
      if (button) { button.click(); clicked=true; }
      await sleep(100);
    }
    await sleep(250);
  }
  if (!cleared()) return {ok:false,error:'Open Recordings, clear the date range until From – To appears, then choose Retry Recording scan.'};
  if ((search.value || '').trim()) return { ok: false, error: 'Clear the Zoom search filter to scan the complete recordings list.' };
  if (guidedRecordingScanStopped) return { ok: false, stopped: true, error: 'Scan stopped before metadata pagination was exhausted.' };
  let apiScan;
  try { apiScan = await requestRecordingMetadataScan(); }
  catch (error) { return { ok: false, error: String(error?.message || error) }; }
  if (guidedRecordingScanStopped) return { ok: false, stopped: true, error: 'Scan stopped before metadata pagination was exhausted.' };
  const assets = apiScan.rows;
  const expected = apiScan.expectedCount;
  const pages = apiScan.pages;
  const availableCount = assets.filter(asset => asset.available === true).length;
  const unavailableCount = assets.filter(asset => asset.available === false).length;
  if (Number.isFinite(expected) && expected !== assets.length) return { ok: false, assets, count: assets.length, pages, expectedCount: expected, error: 'Zoom reports ' + expected + ' rows but the authenticated API returned ' + assets.length + '.' };
  return { ok: true, assets, count: assets.length, pages, expectedCount: expected, availableCount, unavailableCount, exhausted: true };
}
function recordingFailureDiagnostic(error, fallbackStage = 'row-save', item = null, page = null, rowIndex = null) {
  const message = String(error?.message || error || 'Unknown recording export error').replace(/https?:\/\/[^\s]+/g, '[redacted-url]').slice(0, 300);
  const diagnostic = { stage: String(error?.ztdStage || fallbackStage).slice(0, 40), category: /occurrence|source ids|correlat/i.test(message) ? 'id-correlation' : /capture|readiness|ack/i.test(message) ? 'capture-bridge' : /timed out while waiting for transcript/i.test(message) ? 'response-timeout' : /save|download/i.test(message) ? 'file-save' : 'other', error: message };
  const sourceId = String(item?.key || item?.sortKey || '').trim();
  if (sourceId) diagnostic.sourceId = sourceId.slice(0, 160);
  if (Number.isInteger(page) && page > 0) diagnostic.page = page;
  if (Number.isInteger(rowIndex) && rowIndex >= 0) diagnostic.itemIndex = rowIndex + 1;
  return diagnostic;
}

async function saveTranscriptRow(item, plannedEntry) {
  if (!recordingCapability?.available) { const error = new Error(recordingCapability?.reason || 'Recording export is unavailable.'); error.ztdStage = 'capability'; throw error; }
  clearTranscriptResponseQueue();
  log('About to click transcript row', {
    title: item.meta.title,
    meetingId: item.meta.meetingId,
    page: plannedEntry.page,
    targetFilename: plannedEntry.targetFilename,
  });
  item.button.scrollIntoView({ block: 'center', inline: 'nearest' });
  if (!RECORDING_CAPTURE_CONTRACT_VERIFIED) throw new Error('Recording transcript export is blocked because the observed request/response contract is unavailable.');
  const runId = sourceWorkerRun?.runId || currentRunId || 'standalone-' + crypto.randomUUID();
  const sourceId = String(item.key || '');
  let occurrenceId;
  try { occurrenceId = await getRecordingOccurrenceId(sourceId); }
  catch (error) { error.ztdStage = 'occurrence-lookup'; throw error; }
  const capture = { runId, generation: ++nextCaptureGeneration, meetingId: occurrenceId, sourceId };
  if (!capture.meetingId || !capture.sourceId) { const error = new Error('Recording occurrence/source IDs are unavailable; capture cannot be safely correlated.'); error.ztdStage = 'occurrence-lookup'; throw error; }
  activeTranscriptCapture = capture;
  if (sourceWorkerRun?.runId === runId) sourceWorkerRun.captureGeneration = capture.generation;
  let response;
  try {
    try { await waitForCaptureReady(capture, 3000); }
    catch (error) { error.ztdStage = 'capture-ack'; throw error; }
    if (activeTranscriptCapture !== capture || (sourceWorkerRun && sourceWorkerRun.runId !== runId)) { const error = new Error('Recording capture attempt became stale before the row could be opened.'); error.ztdStage = 'stale-check'; throw error; }
    item.button.click();
    log('Clicked transcript row', { title: item.meta.title, targetFilename: plannedEntry.targetFilename });
    log('Waiting for transcript response', { title: item.meta.title, targetFilename: plannedEntry.targetFilename });
    try { response = await waitForTranscriptResponse(20000); }
    catch (error) { error.ztdStage = 'transcript-response'; throw error; }
  } finally { capture.cancelReady?.(); deactivateTranscriptCapture(capture.generation, capture.runId); }
  log('Transcript response received', {
    title: item.meta.title,
    targetFilename: plannedEntry.targetFilename,
    responseUrl: response?.url || null,
    contentType: response?.contentType || '',
    textLength: response?.text?.length || 0,
  });
  let saved;
  try { saved = await saveTranscript({
    filename: plannedEntry.targetFilename,
    content: response.text,
    mimeType: 'text/plain;charset=utf-8',
  }); } catch (error) { error.ztdStage = 'file-save'; throw error; }

  const entry = {
    ...plannedEntry,
    sourceUrl: safeDiagnosticUrl(response.url),
    sourceContentType: response.contentType || '',
    savedFilename: saved?.filename || plannedEntry.targetFilename,
    savedDownloadId: saved?.downloadId || null,
  };

  if (saved?.ok) downloadManifest.push(entry);
  updatePanelSummary();
  log('Saved transcript with final filename', entry);

  if (!saved?.ok) {
    if (saved?.needsUserAction === true) {
      const error = new Error(saved.error);
      error.ztdStage = 'file-save';
      error.stopSource = true;
      error.downloadAttention = true;
      throw error;
    }
    return { ok: false, error: saved?.error || 'Failed to save transcript file.', entry };
  }
  return { ok: true, savedFilename: entry.savedFilename, targetFilename: plannedEntry.targetFilename, occurrenceId: capture.meetingId };
}

async function saveVisiblePage(settingsNow, workerRun = sourceWorkerRun) {
  const pagination = getPaginationState();
  const allRowsNow = scanRows();
  const rowsNow = allRowsNow.filter(r => r.hasDownload);
  const unavailableNow = Math.max(0, allRowsNow.length - rowsNow.length);

  if (!allRowsNow.length) {
    debugCheckpoint('Current-page save found no transcript rows', {
      error: 'No transcript rows were found on the current page.',
      page: pagination.currentPage,
    });
    return { ok: false, error: 'No transcript rows were found on the current page.' };
  }

  const plannedEntries = applyCollisionSafeFilenames(
    rowsNow.map(row => buildPlannedEntry(row, settingsNow, pagination.currentPage)),
    settingsNow
  );

  const results = [];
  let previousItemStartMs = null;
  for (let i = 0; i < rowsNow.length; i++) {
    if (workerRun?.testLimit && results.length >= workerRun.testLimit) break;
    if (saveAllController.stopRequested) {
      return {
        ok: false,
        stopped: true,
        page: pagination.currentPage,
        plannedEntries,
        skippedUnavailable: unavailableNow,
        results,
      };
    }
    debugCheckpoint('Saving current-page transcript row', {
      page: pagination.currentPage,
      rowIndex: i,
      rowKey: rowsNow[i].key,
      title: rowsNow[i].meta?.title || '',
      targetFilename: plannedEntries[i]?.targetFilename || null,
    });
    previousItemStartMs = await waitForNextRecordingStart(previousItemStartMs);
    try { results.push(await saveTranscriptRow(rowsNow[i], plannedEntries[i])); } catch (error) {
      const diagnostic = recordingFailureDiagnostic(error, 'row-save', rowsNow[i], pagination.currentPage, i);
      log('Recording row capture failed', diagnostic);
      if (workerRun && !workerRun.firstError) workerRun.firstError = diagnostic;
      results.push({ ok: false, error: diagnostic.error, diagnostic });
      if (error?.stopSource) { workerRun.downloadBlocked = error.downloadAttention === true; break; }
    }
  }

  return {
    ok: true,
    page: pagination.currentPage,
    plannedEntries,
    skippedUnavailable: unavailableNow,
    results,
  };
}

async function gotoFirstPage() {
  return await navigateToFirstPage({
    getPaginationState,
    rowSignature,
    scanRows,
    waitForRowsChange,
    log,
  });
}

async function gotoNextPage() {
  return await navigateToNextPage({
    getPaginationState,
    rowSignature,
    waitForRowsChange,
    log,
  });
}

function renderPanel(rows, settings) {
  let panel = document.getElementById(PANEL_ID);
  ensureSettingsModal();
  ensurePatternHelpModal();
  ensureAboutModal();
  if (!panel) {
    panel = document.createElement('section');
    panel.id = PANEL_ID;
    panel.classList.add('ztd-collapsed');
    panel.innerHTML = `
      <div class="ztd-header">
        <div class="ztd-header-left">
          <div class="ztd-title-block">
            <strong><span class="ztd-title-zoom">Zoom</span> Transcript Downloader</strong>
          </div>
        </div>
      </div>
      <div class="ztd-status-card">
        <div class="ztd-status-icon" aria-hidden="true">✓</div>
        <div class="ztd-status-copy">
          <div id="ztd-status-main" class="ztd-status-main">0 ready</div>
          <div id="ztd-status-secondary" class="ztd-status-secondary">Waiting for transcript rows</div>
        </div>
      </div>
      <div class="ztd-source-options">
        <div class="ztd-section-label">Sources</div>
        <label><input type="checkbox" id="ztd-source-recordings"> Recording transcripts</label>
        <label><input type="checkbox" id="ztd-source-notes"> My Notes transcripts</label>
      </div>
      <div class="ztd-controls">
        <p id="ztd-recording-export-unavailable" role="status"></p>
        <div class="ztd-button-with-help">
          <button
            type="button"
            id="ztd-save-all"
            disabled
            aria-describedby="ztd-save-all-tooltip"
          >Save selected sources</button>
          <span class="ztd-inline-tooltip" id="ztd-save-all-tooltip" role="tooltip">
            Saves every available transcript across all pages, not just the page you are viewing now.
          </span>
        </div>
        <button type="button" disabled class="ztd-secondary-action" id="ztd-save-page" title="Save only this source's visible list">Save this page</button>
        <button type="button" class="ztd-danger" id="ztd-stop-save-all">Stop</button>
      </div>
      <div class="ztd-meta-section">
        <div class="ztd-section-label">Save location</div>
        <div class="ztd-destination-card">
          <span id="ztd-destination"></span>
        </div>
      </div>
      <div class="ztd-activity-card">
        <div class="ztd-section-label">Activity</div>
        <div id="ztd-activity-note" class="ztd-activity-note"></div>
      </div>
      <div class="ztd-footer-actions">
        <button type="button" class="ztd-icon-button ztd-icon-settings" id="ztd-settings" title="Settings" aria-label="Open settings"><span class="ztd-icon-glyph" aria-hidden="true">⚙</span></button>
        <button type="button" class="ztd-icon-button ztd-icon-help" id="ztd-readme-help" title="Help and About" aria-label="Open help and about">ⓘ</button>
        <button type="button" class="ztd-icon-button ztd-icon-expand" id="ztd-collapse" title="Expand panel" aria-label="Expand panel">⇱</button>
        <button type="button" class="ztd-icon-button ztd-icon-close" id="ztd-close" title="Close panel" aria-label="Close panel">✕</button>
      </div>
      <pre id="ztd-output"></pre>
      <div class="ztd-spacer" style="height:10px"></div>
      <div class="ztd-debug-row">
        <label><input type="checkbox" id="ztd-debug-toggle"> Show debug</label>
      </div>
      <div id="ztd-debug-wrap" hidden>
        <pre id="ztd-log"></pre>
      </div>
    `;
    document.body.appendChild(panel);
    panel.hidden = guidedWorkspace;

    panel.querySelector('#ztd-close').addEventListener('click', () => { panel.remove(); ensureLauncher(); });
    panel.querySelector('#ztd-settings').addEventListener('click', async () => { const settingsModal = await populateSettingsModal(); settingsModal.hidden = false; });
    panel.querySelector('#ztd-readme-help').addEventListener('click', () => {
      ensureAboutModal().hidden = false;
    });
    panel.querySelector('#ztd-collapse').addEventListener('click', event => {
      panel.classList.toggle('ztd-collapsed');
      const collapsed = panel.classList.contains('ztd-collapsed');
      event.currentTarget.textContent = collapsed ? '⇱' : '⇲';
      event.currentTarget.title = collapsed ? 'Expand panel' : 'Collapse panel';
      event.currentTarget.setAttribute('aria-label', collapsed ? 'Expand panel' : 'Collapse panel');
    });
    panel.querySelector('#ztd-debug-toggle').addEventListener('change', applyDebugVisibility);
    const sourceRecordings = panel.querySelector('#ztd-source-recordings');
    const sourceNotes = panel.querySelector('#ztd-source-notes');
    const storedSources = sourceApi?.normalizeSources(settings.sources);
    const capabilityNote = panel.querySelector('#ztd-recording-export-unavailable');
    if (capabilityNote && !recordingCapability?.available) capabilityNote.textContent = recordingCapability?.reason || 'Recording export is unavailable.';
    sourceRecordings.checked = storedSources?.recordings ?? true;
    sourceNotes.checked = storedSources?.myNotes ?? false;
    const persistSources = async () => {
      const sources = { recordings: sourceRecordings.checked, myNotes: sourceNotes.checked };
      await setSettings({ sources });
      currentSettings = { ...(currentSettings || {}), sources };
    };
    sourceRecordings.addEventListener('change', persistSources);
    sourceNotes.addEventListener('change', persistSources);

    recordingWorkerActions.all = async (workerRun = sourceWorkerRun) => {
      if (!recordingCapability?.available) { showToast(recordingCapability?.reason || 'Recording export is unavailable.', 'warn', 8000); return { ok: false, error: recordingCapability?.reason }; }
      if (!workerRun) { await startCoordinatedSourceRun('all'); return; }
      if (sourceWorkerRun !== workerRun) throw new Error('Recording worker run is no longer current.');
      const settingsNow = workerRun.settings || await getSettings();
      currentDownloadFolderName = workerRun.folderName || buildDownloadFolderPath(settingsNow.downloadSubfolder);
      stickyPanelMessage = {
        ok: true,
        message: 'Download job is running.',
        detail: 'Keep this tab open while transcripts are captured and saved with final names. You can use Stop to halt after the current item.',
        folderName: currentDownloadFolderName
      };
      workerRun.localRunId = `run-${Date.now()}`;
      currentRunId = workerRun.localRunId;
      workerRun.controlActive = true;
      window.postMessage({ source: 'ztd-recording-worker-control', active: true }, location.origin);
      workerRun.downloadBatchAttempted = true;
      await startDownloadBatch({ runId: workerRun.localRunId, folderName: currentDownloadFolderName, mode: 'direct-save' });
      downloadManifest = [];
      updatePanelSummary();
      saveAllController = { running: true, stopRequested: workerRun.stopRequested === true };
      setSaveAllRunning(true);
      showToast(`Download job started. Files will be saved in Downloads/${currentDownloadFolderName}.`, 'info', 5000);

      const results = [];
      let plannedEntries = [];
      let pagesVisited = 0;
      let skippedUnavailable = 0;
      let savePageNumber = 1;
      let workerError = null;

      try {
        debugCheckpoint('Resetting to page 1 before planning download', {
          runId: currentRunId,
          folderName: currentDownloadFolderName,
        });
        const reset = await gotoFirstPage();
        if (!reset.ok) {
          workerError = reset.error;
          debugCheckpoint('Reset to page 1 before planning failed', { error: reset.error });
          return;
        }

        await sleep(800);
        scheduleRescan();

        debugCheckpoint('Planning final filenames across all pages');
        const plan = await collectDownloadPlan(settingsNow, workerRun);
        if (!plan.ok) {
          workerError = plan.error;
          debugCheckpoint('Planning failed', plan);
          return;
        }

        plannedEntries = plan.entries;
        pagesVisited = plan.pagesVisited;
        skippedUnavailable = plan.skippedUnavailable;
        debugCheckpoint('Planning complete', {
          plannedEntries: plannedEntries.length,
          pagesVisited,
          skippedUnavailable,
        });

        debugCheckpoint('Resetting to page 1 before save pass');
        const resetForSave = await gotoFirstPage();
        if (!resetForSave.ok) {
          workerError = resetForSave.error;
          debugCheckpoint('Reset to page 1 before save pass failed', { error: resetForSave.error });
          return;
        }

        await sleep(800);
        debugCheckpoint('Save pass starting', {
          plannedEntries: plannedEntries.length,
          pagesVisited,
        });

        let previousItemStartMs = null;
        while (true) {
          const allRowsNow = scanRows();
          const wantedIds = workerRun.scope?.itemIds?.recordings;
          const rowsNow = allRowsNow.filter(r => r.hasDownload && (!wantedIds || wantedIds.includes(r.key)));
          const pagination = getPaginationState();

          if (!allRowsNow.length) {
            workerError = 'Save pass found no transcript rows. Scan again.';
            debugCheckpoint('Save pass found no transcript rows', {
              page: savePageNumber,
              error: 'No transcript rows were found after page reset/navigation.',
            });
            return;
          }

          const pageEntries = plannedEntries.filter(entry => entry.page === savePageNumber);
          debugCheckpoint('Checking live page against plan', {
            page: savePageNumber,
            totalPages: pagination.totalPages,
            expectedRows: pageEntries.length,
            actualRows: rowsNow.length,
          });
          if (!rowsMatchPlan(rowsNow, pageEntries)) {
            workerError = 'Live page does not match planned rows. Scan again.';
            debugCheckpoint('Live page does not match planned rows', {
              error: 'The live Zoom page no longer matches the planned transcript list. Refresh and try again.',
              page: savePageNumber,
              expectedRows: pageEntries.length,
              actualRows: rowsNow.length,
              plannedRowKeys: pageEntries.map(entry => entry.rowKey),
              actualRowKeys: rowsNow.map(row => row.key),
            });
            return;
          }

          debugCheckpoint('Live page matched plan', {
            page: savePageNumber,
            rows: rowsNow.length,
            savedSoFar: downloadManifest.length,
          });
          log('Saving page', {
            page: savePageNumber,
            totalPages: pagination.totalPages,
            downloadableRows: rowsNow.length,
            savedSoFar: downloadManifest.length,
          });

          for (let i = 0; i < rowsNow.length; i++) {
    if (workerRun.testLimit && results.length >= workerRun.testLimit) break;
            if (saveAllController.stopRequested) {
              results.push({ stopped: true, page: savePageNumber, processed: downloadManifest.length, skippedUnavailable });
              setOutput(results);
              return;
            }
            debugCheckpoint('Saving transcript row', {
              page: savePageNumber,
              rowIndex: i,
              rowKey: rowsNow[i].key,
              title: rowsNow[i].meta?.title || '',
              targetFilename: pageEntries[i]?.targetFilename || null,
            });
            previousItemStartMs = await waitForNextRecordingStart(previousItemStartMs);
            try { results.push(await saveTranscriptRow(rowsNow[i], pageEntries[i])); } catch (error) { const diagnostic = recordingFailureDiagnostic(error, 'row-save', rowsNow[i], savePageNumber, i); log('Recording row capture failed', diagnostic); if (!workerRun.firstError) workerRun.firstError = diagnostic; results.push({ ok: false, error: diagnostic.error, diagnostic }); if (error?.stopSource) { workerRun.downloadBlocked = error.downloadAttention === true; break; } } if (sourceWorkerRun === workerRun) { const progress = recordingProgressSnapshot(workerRun, results, skippedUnavailable); chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:sourceWorkerProgress', payload: { runId: workerRun.runId, progress, firstError: workerRun.firstError || null, message: 'Processed ' + (progress.saved + progress.skipped + progress.failed) + (Number.isFinite(progress.total) ? ' of ' + progress.total : '') + ' recording transcripts.' } }).catch(() => {}); } if (workerRun.diagnosticStopAfterFirstFailure && workerRun.firstError) break;
          }

          if (workerRun.downloadBlocked || (workerRun.testLimit && results.length >= workerRun.testLimit) || (workerRun.diagnosticStopAfterFirstFailure && workerRun.firstError)) break;
          const moved = await gotoNextPage();
          if (!moved.ok) {
            if (moved.reason !== 'no-next-page' || savePageNumber !== pagesVisited || results.length !== plannedEntries.length) {
              workerError = 'Recording export incomplete on page ' + savePageNumber + '. Completed files were preserved.';
              return;
            }
            break;
          }
          savePageNumber += 1;
          debugCheckpoint('Moved to next page for save pass', {
            nextPage: savePageNumber,
          });
          await sleep(800);
        }
      } finally {
        const failed = results.filter(result => result && result.ok === false).length;
        await completeRecordingWorker(workerRun, { saved: results.filter(result => result?.ok).length, savedOccurrenceIds: workerRun.settings?.avoidDuplicateMeetings === false ? [] : recordingSavedOccurrenceIds(results), skipped: skippedUnavailable, failed: failed + (workerError && !saveAllController.stopRequested ? 1 : 0), error: workerError, firstError: workerRun.firstError || null, failedItems: results.filter(result => result?.ok === false && result?.diagnostic).map(result => result.diagnostic), needsUserAction: workerRun.downloadBlocked ? { url: location.href, reason: workerRun.firstError?.error, downloadAttention: true } : null, stopped: saveAllController.stopRequested });
      }

      stickyPanelMessage = null;
      const completionSummary = {
        pagesVisited,
        planned: plannedEntries.length,
        downloaded: downloadManifest.length,
        skippedUnavailable,
        results,
      };
      panel.querySelector('#ztd-activity-note').textContent = `Finished processing ${plannedEntries.length} planned transcript${plannedEntries.length === 1 ? '' : 's'} across ${pagesVisited} page${pagesVisited === 1 ? '' : 's'}. Saved ${downloadManifest.length}.`;
      panel.querySelector('#ztd-output').textContent = JSON.stringify(completionSummary, null, 2);
      showToast(`Download job finished. Saved ${downloadManifest.length} transcript${downloadManifest.length === 1 ? '' : 's'} with final filenames.`, 'success', 5000);
    };
    panel.querySelector('#ztd-save-all').addEventListener('click', () => recordingWorkerActions.all());

    recordingWorkerActions.page = async (workerRun = sourceWorkerRun) => {
      if (!recordingCapability?.available) { showToast(recordingCapability?.reason || 'Recording export is unavailable.', 'warn', 8000); return { ok: false, error: recordingCapability?.reason }; }
      if (!workerRun) { await startCoordinatedSourceRun('page'); return; }
      if (sourceWorkerRun !== workerRun) throw new Error('Recording worker run is no longer current.');
      const settingsNow = workerRun.settings || await getSettings();
      const pagination = getPaginationState();
      currentDownloadFolderName = workerRun.folderName || buildDownloadFolderPath(settingsNow.downloadSubfolder);
      stickyPanelMessage = {
        ok: true,
        message: `Saving transcripts from page ${pagination.currentPage}.`,
        detail: 'Only the transcripts visible on this page will be captured and saved.',
        folderName: currentDownloadFolderName
      };
      workerRun.localRunId = `run-${Date.now()}`;
      currentRunId = workerRun.localRunId;
      workerRun.controlActive = true;
      window.postMessage({ source: 'ztd-recording-worker-control', active: true }, location.origin);
      workerRun.downloadBatchAttempted = true;
      await startDownloadBatch({ runId: workerRun.localRunId, folderName: currentDownloadFolderName, mode: 'direct-save-current-page' });
      downloadManifest = [];
      updatePanelSummary();
      saveAllController = { running: true, stopRequested: workerRun.stopRequested === true };
      setSaveAllRunning(true);
      showToast(`Current-page save started. Files will be saved in Downloads/${currentDownloadFolderName}.`, 'info', 5000);

      let result;
      try {
        if (workerRun.scope?.page > 1) {
          for (let p = 1; p < workerRun.scope.page; p++) { const moved = await gotoNextPage(); if (!moved.ok) throw new Error('Could not restore the originating page.'); await sleep(800); }
        }
        if (workerRun.scope?.rowKeys && JSON.stringify(scanRows().map(r => r.key)) !== JSON.stringify(workerRun.scope.rowKeys)) throw new Error('The worker list no longer matches the originating visible page.');
        result = await saveVisiblePage(settingsNow, workerRun);
        if (!result.ok) {
          debugCheckpoint('Current-page save failed', result);
          return;
        }
        stickyPanelMessage = null;
        panel.querySelector('#ztd-activity-note').textContent = `Finished saving page ${result.page}. Saved ${downloadManifest.length} transcript${downloadManifest.length === 1 ? '' : 's'} from the current page.`;
        panel.querySelector('#ztd-output').textContent = JSON.stringify({
          page: result.page,
          planned: result.plannedEntries.length,
          downloaded: downloadManifest.length,
          skippedUnavailable: result.skippedUnavailable,
          results: result.results,
        }, null, 2);
        showToast(`Current page finished. Saved ${downloadManifest.length} transcript${downloadManifest.length === 1 ? '' : 's'}.`, 'success', 5000);
      } finally {
        const failed = (result?.results || []).filter(item => item && item.ok === false).length;
        await completeRecordingWorker(workerRun, { saved: (result?.results || []).filter(item => item?.ok).length, savedOccurrenceIds: workerRun.settings?.avoidDuplicateMeetings === false ? [] : recordingSavedOccurrenceIds(result?.results), skipped: result?.skippedUnavailable || 0, failed: failed || (!result?.ok && !saveAllController.stopRequested ? 1 : 0), stopped: saveAllController.stopRequested });
      }
    };
    panel.querySelector('#ztd-save-page').addEventListener('click', () => recordingWorkerActions.page());

    panel.querySelector('#ztd-stop-save-all').addEventListener('click', () => {
      if (sourceRunRequested) {
        chrome.runtime.sendMessage({ type: `${EXTENSION_NS}:stopSourceRun` }).catch(() => {});
        stickyPanelMessage = 'Stop requested. The current export will finish before the batch stops.';
        panel.querySelector('#ztd-activity-note').textContent = stickyPanelMessage;
        panel.querySelector('#ztd-output').textContent = stickyPanelMessage;
        return;
      }
      if (saveAllController.running) {
        saveAllController.stopRequested = true;
        stickyPanelMessage = 'Stop requested. Will halt after the current transcript finishes saving.';
        panel.querySelector('#ztd-activity-note').textContent = stickyPanelMessage;
        panel.querySelector('#ztd-output').textContent = stickyPanelMessage;
        showToast('Stop requested. The job will halt after the current item.', 'warn', 4000);
      }
    });
  }

  currentSettings = settings;
  ensureLauncher();
  setStatus(rows);
  updatePanelSummary();
  const logEl = document.getElementById('ztd-log');
  if (logEl) logEl.textContent = logLines.join('\n');
  applyDebugVisibility();
  setSaveAllRunning(saveAllController.running);
}

async function boot(verbose = false) {
  installPageHook();
  ensureLauncher();
  const settings = await getSettings();
  const rows = collectRows();
  renderPanel(rows, settings);
  scheduleRescan();
  if (verbose) {
    log('Panel ready', {
      rows: rows.length,
      total: transcriptCountText(),
      pagination: getPaginationState(),
      tracked: downloadManifest.length,
      delayMs: SAVE_ALL_DELAY_MS,
    });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'zoomTranscriptExtension:setGuidedWorkspace') {
    guidedWorkspaceStateVersion += 1;
    guidedWorkspace = message.payload?.active === true;
    const panel = document.getElementById(PANEL_ID); if (panel) panel.hidden = guidedWorkspace;
    const launcher = document.getElementById(LAUNCHER_ID); if (launcher) launcher.style.display = guidedWorkspace ? 'none' : (panel ? 'none' : 'block');
    sendResponse({ ok: true }); return false;
  }
  if (message?.type === 'zoomTranscriptExtension:ping') {
    sendResponse({ ok: true, recordingCapabilityVersion: recordingCapability?.version ?? null, recordingCapabilityAvailable: recordingCapability?.available === true });
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:checkAccess') {
    const login = !!document.querySelector('input[type="password"]');
    const ok = !login && location.pathname.startsWith('/recording/meeting/transcript') &&
      !!document.querySelector('input[placeholder="Search by topic or meeting ID"]') &&
      !!document.querySelector('[role="combobox"][aria-label="Select a period of time"]');
    sendResponse({ok,login}); return false;
  }
  if (message?.type === 'zoomTranscriptExtension:scanGuidedRecordings') {
    scanGuidedRecordingInventory().then(sendResponse).catch(error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === 'zoomTranscriptExtension:stopGuidedScan') { guidedRecordingScanStopped = true; const pending = pendingRecordingMetadataScan; if (pending) { clearTimeout(pending.timer); pendingRecordingMetadataScan = null; pending.reject(new Error('Scan stopped before metadata pagination was exhausted.')); } sendResponse({ ok: true }); return false; }
  if (message?.type === 'zoomTranscriptExtension:startGuidedDownload') {
    if ((message.payload?.selected || []).includes('recordings') && !recordingCapability?.available) { sendResponse({ ok: false, error: recordingCapability?.reason || 'Recording export is unavailable.' }); return false; }
    if (message.payload?.itemIds) startCoordinatedSourceRun('all', message.payload?.selected || [], message.payload?.totals || null, message.payload?.diagnosticStopAfterFirstFailure === true, message.payload?.settings || null, message.payload?.resumeCheckpoint || null, message.payload?.itemIds || null);
    else startCoordinatedSourceRun('all', message.payload?.selected || [], message.payload?.totals || null, message.payload?.diagnosticStopAfterFirstFailure === true, message.payload?.settings || null, message.payload?.resumeCheckpoint || null);
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:stopGuidedDownload') {
    chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:stopSourceRun' }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:getSourceWorkerState') {
    sendResponse({ runId: sourceWorkerRun?.runId || currentRunId || null, active: sourceRunRequested === true || saveAllController.running === true });
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:workerStartRecordings') {
    if (!recordingCapability?.available) { sendResponse({ ok: false, error: recordingCapability?.reason || 'Recording export is unavailable.' }); return false; }
    const admission = admitRecordingWorkerRun(message.payload || {});
    if (!admission.accepted) {
      sendResponse({ ok: admission.duplicate === true, duplicate: admission.duplicate === true, error: admission.error || undefined });
      if (!admission.duplicate && typeof message.payload?.runId === 'string') {
        chrome.runtime.sendMessage({ type: `${EXTENSION_NS}:sourceWorkerCompleted`, payload: { runId: message.payload.runId, source: 'recordings', saved: 0, skipped: 0, failed: 1, stopped: false, error: admission.error } }).catch(() => {});
      }
      return false;
    }
    sourceWorkerRun = admission.run;
    const run = sourceWorkerRun;
    currentRunId = run.runId;
    saveAllController = { running: true, stopRequested: run.stopRequested === true };
    sendResponse({ ok: true });
    startRecordingWorker(run);
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:stopSourceWorker') {
    saveAllController.stopRequested = true;
    if (sourceWorkerRun) sourceWorkerRun.stopRequested = true;
    deactivateTranscriptCapture(sourceWorkerRun?.captureGeneration, sourceWorkerRun?.runId);
    flushPendingTranscriptWaiters(new Error('Recording capture stopped.'));
    sendResponse({ ok: true });
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:sourceRunProgress') {
    if (message.payload?.guided === true) showGuidedStatus((message.payload?.source === 'recordings' ? 'Recording transcripts: ' : 'My Notes: ') + (message.payload?.message || message.payload?.state || 'Working'), true, message.payload?.progress || null, true, message.payload?.runId || null, message.payload?.state === 'stopping');
    chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:guidedStatus', payload: { message: (message.payload?.source === 'recordings' ? 'Recording transcripts: ' : 'My Notes: ') + (message.payload?.message || message.payload?.state || 'Working'), progress: message.payload?.progress || null } }).catch(() => {});
    const activity = document.querySelector('#ztd-activity-note');
    if (activity) activity.textContent = (message.payload?.source === 'recordings' ? 'Recording transcripts: ' : 'My Notes transcripts: ') + (message.payload?.message || message.payload?.state || 'Working');
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:sourceRunFinished' || message?.type === 'zoomTranscriptExtension:sourceRunPaused') {
    if (message.payload?.guided === true) { if (message.payload?.needsUserAction) showGuidedStatus('Action needed: ' + message.payload.needsUserAction.reason, true); else hideGuidedStatus(); }
    chrome.runtime.sendMessage({ type: 'zoomTranscriptExtension:guidedFinished', payload: { message: message.payload?.needsUserAction ? 'Action needed: ' + message.payload.needsUserAction.reason : 'Downloads finished. Review saved, unavailable, failed, and pending totals for each source.', results: message.payload?.results, folderName: message.payload?.folderName || null, needsUserAction: message.payload?.needsUserAction || null } }).catch(() => {});
    sourceRunRequested = false;
    saveAllController.running = false;
    setSaveAllRunning(false);
    const payload = message.payload || {};
    const summary = { folder: payload.folderName, sources: payload.results, needsUserAction: payload.needsUserAction || null };
    const sourceError = Object.entries(payload.results || {}).find(([, result]) => result?.error);
    const activity = document.querySelector('#ztd-activity-note');
    if (activity) activity.textContent = payload.needsUserAction ? 'Action needed: ' + payload.needsUserAction.reason + ' (' + payload.needsUserAction.url + ')' : sourceError ? (sourceError[0] === 'myNotes' ? 'My Notes' : 'Recordings') + ' failed: ' + sourceError[1].error : 'Source batch finished. See per-source saved / skipped / failed counts below.';
    setOutput(summary);
    if (payload.needsUserAction) showToast('Action needed in the dedicated Zoom worker tab.', 'warn', 8000);
    else if (sourceError) showToast('A source failed. See the error and completed-download counts below.', 'warn', 8000);
    else showToast('Selected source batch finished.', 'success', 5000);
    return false;
  }
  if (message?.type === 'zoomTranscriptExtension:openPanel') {
    boot(true).then(() => sendResponse({ ok: true })).catch(error => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
});

window.addEventListener('message', handleTranscriptResponseMessage);

const observer = new MutationObserver(() => {
  scheduleRescan();
  if (!document.getElementById(PANEL_ID)) ensureLauncher();
});
observer.observe(document.documentElement, { childList: true, subtree: true });

const initialGuidedWorkspaceStateVersion = guidedWorkspaceStateVersion;
chrome.runtime.sendMessage({ type: `${EXTENSION_NS}:getGuidedTabState` }).then(state => { if (shouldApplyInitialGuidedTabState(initialGuidedWorkspaceStateVersion)) guidedWorkspace = state?.guided === true; return boot(); }).catch(() => boot()).catch(error => log('Initial boot failed', String(error)));

})();
