(() => {
  const el = id => document.getElementById(id);
  let rows = [], current, sources, refresh, excluded = new Set();
  const fields = ['asset-search','asset-from','asset-to'];
  const key = a => JSON.stringify([a.source,a.sourceId]);
  function calendarDay(raw) {
    if (!raw) return '';
    const iso = String(raw).match(/^([0-9]{4}-[0-9]{2}-[0-9]{2})/);
    if (iso) return iso[1];
    const date = new Date(/^[0-9]{13}$/.test(raw) ? Number(raw) : raw);
    if (!Number.isFinite(+date)) return '';
    return [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
  }
  function selection(inv, enabled) {
    if (!inv || inv !== current) return {};
    const ids = {};
    for (const {li,a,box} of rows) {
      if (!li.hidden && box.checked && !box.disabled && enabled.includes(a.source))
        (ids[a.source] ||= []).push(a.sourceId);
    }
    return ids;
  }
  function count() { return Object.values(selection(current,sources?.()||[])).flat().length; }
  function update() {
    const [query,from,to] = fields.map(id=>el(id).value.trim().toLowerCase());
    for (const {li,a,day} of rows) {
      li.hidden = !a.title.toLowerCase().includes(query) || Boolean((from||to) && (!day || (from && day<from) || (to && day>to)));
    }
    const totals = {recordings:0,myNotes:0}, matches = {...totals};
    for (const {li,a} of rows) { totals[a.source]++; if (!li.hidden) matches[a.source]++; }
    for (const [id,name] of [['recordings','Recordings'],['myNotes','My Notes']]) {
      const heading = el('heading-'+id);
      if (heading) heading.textContent = name+' · '+matches[id]+' of '+totals[id];
    }
    const matching = matches.recordings + matches.myNotes;
    el('selection-count').textContent = from && to && from>to ? 'End date must follow start date.' : matching+' matching transcripts · '+count()+' selected for download';
    refresh?.();
    for(const list of document.querySelectorAll('.asset-list')) list.dispatchEvent(new Event('scroll'));
  }
  function begin(inv, readSources) {
    if (inv !== current) excluded.clear();
    current = inv; sources = readSources; rows = [];
    queueMicrotask(update);
  }
  function attach(li,a) {
    const box = document.createElement('input');
    box.type='checkbox'; box.disabled=!a.sourceId || !current.scans[a.source]?.ok;
    box.checked=!box.disabled && !excluded.has(key(a));
    box.setAttribute('aria-label','Include '+a.title+' '+a.date+' from '+a.source);
    box.onchange=()=>{ if(box.checked) excluded.delete(key(a)); else excluded.add(key(a)); update(); };
    li.append(box); rows.push({li,a,box,day:calendarDay(a.date)});
  }
  async function refreshHistory() {
    const {keepExportHistory,exportHistory=[]} = await chrome.storage.local.get(['keepExportHistory','exportHistory']);
    el('keep-history').checked=Boolean(keepExportHistory);
    el('history-rows').replaceChildren();
    if (!keepExportHistory) return;
    for (const row of exportHistory.slice(0,20)) {
      const li=document.createElement('li');
      li.textContent = new Date(row.time).toLocaleString()+' · '+row.saved+' saved · '+row.failed+' failed · '+row.pending+' pending · '+row.skipped+' unavailable · '+row.duplicatesAvoided+' duplicates avoided';
      el('history-rows').append(li);
    }
  }
  function init(onChange) {
    refresh=onChange;
    for (const id of fields) el(id).oninput=update;
    for (const checked of [true,false]) el(checked?'check-visible':'uncheck-visible').onclick=()=>{
      for (const {box,li,a} of rows) if (!li.hidden && !box.disabled) {
        box.checked=checked; if(checked) excluded.delete(key(a)); else excluded.add(key(a));
      }
      update();
    };
    el('clear-filters').onclick=()=>{ for(const id of fields) el(id).value=''; update(); };
    el('keep-history').onchange=async e=>{
      const enabled=e.target.checked;
      await chrome.storage.local.set({keepExportHistory:enabled,...(!enabled?{exportHistory:[]}: {})});
      await refreshHistory();
    };
    el('clear-history').onclick=async()=>{await chrome.storage.local.remove('exportHistory');await refreshHistory();};
    refreshHistory();
  }
  globalThis.ZTDReview={init,attach,begin,selection,count,refreshHistory};
})();
