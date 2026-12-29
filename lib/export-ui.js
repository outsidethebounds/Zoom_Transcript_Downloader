(() => {
  const el = id => document.getElementById(id);
  let retry = {}, previous, start, initial, source, restore = [];
  function init(save) {
    el('open-downloads').onclick = () => chrome.downloads.showDefaultFolder();
    el('retry-items').onclick = () => { if (Object.keys(retry).length) save(retry); };
  }
  function progress(message, counts) {
    if (!restore.length) {
      previous = document.activeElement;
      const overlay = el('job-shade');
      restore = [...overlay.parentElement.children].filter(n => n !== overlay && !n.inert);
      for (const n of restore) n.inert = true;
      el('job-stop').focus();
      el('export-actions').hidden = true;
    }
    const meter = el('export-progress'), label = el('export-estimate');
    if (!Number.isFinite(counts?.pending)) {
      meter.removeAttribute('value'); label.textContent = 'Preparing…'; return;
    }
    const done = ['saved','skipped','duplicatesAvoided','failed'].reduce((n,k)=>n+(Number(counts[k])||0),0);
    const total = done + counts.pending;
    meter.max = Math.max(1,total); meter.value = done;
    const next = String(message).split(':')[0];
    if (next !== source || done < initial) { source = next; initial = done; start = Date.now(); }
    const elapsed = Date.now()-start;
    const eta = done-initial >= 3 && elapsed > 3000 && counts.pending
      ? ' · about '+Math.ceil(elapsed*counts.pending/(done-initial)/60000)+' min left for this source' : '';
    label.textContent = done+' of '+total+' processed'+eta;
  }
  function close() {
    for (const n of restore) n.inert = false;
    restore = []; source = null;
    if (previous?.isConnected) previous.focus();
    previous = null;
  }
  function terminal(payload, inventory) {
    retry = {};
    globalThis.ZTDReview?.refreshHistory();
    const results = payload?.results || {};
    const rows = Object.values(results);
    const incomplete = !rows.length || rows.some(r=>r.failed || r.error || r.pending);
    el('export-actions').hidden = false;
    el('export-state').textContent = payload?.stopped ? 'Stopped' : payload?.needsUserAction || payload?.resumeAvailable ? 'Paused' :
      payload?.interrupted || incomplete ? 'Incomplete — check remaining items' : 'Complete';
    for (const [key,r] of Object.entries(results)) {
      const ids = new Set((r.failedItems||[]).filter(d=>d.stage!=='rate-limit' && d.category!=='rate-limit').map(d=>d.sourceId).filter(Boolean));
      const matches = inventory?.assets?.filter(a=>a.source===key && ids.has(a.sourceId)) || [];
      if (ids.size && matches.length===ids.size && new Set(matches.map(a=>a.sourceId)).size===ids.size) retry[key]=[...ids];
    }
    el('retry-items').hidden = Boolean(payload?.resumeAvailable || payload?.needsUserAction || !Object.keys(retry).length);
  }
  globalThis.ZTDExportUI = { init, progress, close, terminal };
})();
