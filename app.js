// app.js
(function () {
  const $ = s => {
    const el = document.querySelector(s);
    if (!el) throw new Error('Page element ' + s + ' is missing; index.html and app.js are out of sync (hard-refresh with Ctrl+F5 or re-upload both files).');
    return el;
  };
  const $$ = s => document.querySelectorAll(s);
  const CFG = window.HEATMAP_CONFIG || {};
  const state = {
    lookup: new Map(), latLngCache: new Map(),
    datasets: [], active: null, layers: [],
    points: [], pointByPin: new Map(), hits: [], pinnedPin: null,
    map: null, ov: null, canvas: null, cursor: false,
    layersTouched: false, activeTouched: false, needFit: false,
    pivotSheet: null, pivotCol: null, filterSheetId: null,
    mapOk: false, lookupOk: false,
    stampCanvas: null, stampRadius: 0,
    ver: 0, lastKey: ''
  };
  // Web-Mercator "world" coordinates (0..256), computed once per point so each frame is plain arithmetic.
  const mercX = lng => (lng + 180) / 360 * 256;
  const mercY = lat => { const s = Math.sin(lat * Math.PI / 180); return 128 - 256 * Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
  const nf = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
  const nf1 = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 1 });
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const dsById = id => state.datasets.find(d => d.id === id) || null;
  const dsOf = L => dsById(L.ds);
  const multi = () => state.datasets.length > 1;

  // Tab switching
  $$('.tab-btn').forEach(btn => {
    btn.onclick = () => {
      $$('.tab-btn').forEach(b => b.classList.remove('active'));
      $$('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      $('#' + btn.dataset.tab).classList.add('active');
    };
  });

  // Setup status pill toggle
  $('#statusPill').onclick = () => $('#setupDrawer').classList.toggle('open');
  function updateSetupPill() {
    const pill = $('#statusPill'), drawer = $('#setupDrawer');
    if (state.mapOk && state.lookupOk) {
      pill.textContent = '● Ready (' + state.lookup.size.toLocaleString() + ' pins)';
      pill.className = 'ok';
      drawer.classList.remove('open');
    } else {
      pill.textContent = '⚠ Setup Required';
      pill.className = 'err';
    }
  }

  function buildRamp(name, stops) {
    const lut = new Uint8ClampedArray(1024);
    for (let i = 0; i < 256; i++) {
      const t = i / 255; let k = 0;
      while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
      const a = stops[k], b = stops[k + 1], span = b[0] - a[0];
      const f = span > 0 ? clamp((t - a[0]) / span, 0, 1) : 0;
      for (let c = 0; c < 3; c++) lut[i * 4 + c] = Math.round(a[1][c] + (b[1][c] - a[1][c]) * f);
      lut[i * 4 + 3] = Math.round(255 * (a[1][3] + (b[1][3] - a[1][3]) * f));
    }
    return {
      name, stops, lut,
      css: 'linear-gradient(90deg,' + stops.map(s => 'rgb(' + s[1].slice(0, 3).join(',') + ') ' + Math.round(s[0] * 100) + '%').join(',') + ')',
      accent: stops[stops.length - 1][1].slice(0, 3)
    };
  }

  function fromColours(name, cols) {
    const n = cols.length, stops = [[0, cols[0].concat(0)], [0.15, cols[0].concat(0.8)]];
    for (let i = 1; i < n; i++) stops.push([0.35 + 0.65 * (i - 1) / (n - 2), cols[i].concat(1)]);
    return buildRamp(name, stops);
  }

  const RAMPS = {
    orig:    buildRamp('Classic (Blue → Green → Yellow → Red)', [[0, [43,131,186,0]], [.15, [43,131,186,.8]], [.35, [171,221,164,1]], [.55, [255,255,191,1]], [.78, [253,174,97,1]], [1, [215,25,28,1]]]),
    warm:    buildRamp('Neon Gold → Crimson', [[0, [255,214,0,0]], [.15, [255,214,0,.85]], [.5, [255,122,0,1]], [1, [210,0,40,1]]]),
    cool:    buildRamp('Cyan → Electric Blue', [[0, [0,214,255,0]], [.15, [0,214,255,.85]], [.5, [31,120,224,1]], [1, [27,20,100,1]]]),
    purples: fromColours('Purples', [[158,154,200], [117,107,177], [84,39,143], [63,0,125]]),
    greens:  fromColours('Emeralds', [[116,196,118], [49,163,84], [0,109,44], [0,68,27]]),
    magma:   fromColours('Magma', [[254,176,120], [241,96,93], [183,55,121], [114,31,129], [44,17,95]]),
    reds:    fromColours('Reds', [[252,174,145], [251,106,74], [222,45,38], [165,15,21]])
  };
  const NEXT_RAMPS = ['warm', 'cool', 'orig', 'purples', 'greens', 'magma', 'reds'];
  const SHAPES = ['circle', 'square', 'diamond', 'triangle'];
  const SHAPE_ICON = { circle: '●', square: '■', diamond: '◆', triangle: '▲' };

  function norm(q, scl, mx) {
    if (!(mx > 0)) return 0;
    if (scl === 'sqrt') return Math.sqrt(q / mx);
    if (scl === 'log') return Math.log(1 + q) / Math.log(1 + mx);
    return q / mx;
  }

  function unnorm(t, scl, mx) {
    if (scl === 'sqrt') return t * t * mx;
    if (scl === 'log') return Math.exp(t * Math.log(1 + mx)) - 1;
    return t * mx;
  }

  const STYLES = {
    gray: [{ featureType: 'poi', stylers: [{ visibility: 'off' }] }, { stylers: [{ saturation: -85 }, { lightness: 20 }] }],
    dark: [
      { elementType: 'geometry', stylers: [{ color: '#1d2026' }] },
      { elementType: 'labels.text.fill', stylers: [{ color: '#8c939e' }] },
      { elementType: 'labels.text.stroke', stylers: [{ color: '#161920' }] },
      { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0d1117' }] },
      { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#2b303c' }] },
      { featureType: 'poi', stylers: [{ visibility: 'off' }] },
      { featureType: 'administrative', elementType: 'geometry.stroke', stylers: [{ color: '#454c59' }] }
    ]
  };

  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const nextFrame = f => window.requestAnimationFrame ? window.requestAnimationFrame(f) : setTimeout(f, 16);
  const setStatus = (sel, msg, kind) => {
    const e = $(sel);
    if (!e) return;
    e.textContent = (kind === 'ok' ? '✓ ' : kind === 'err' ? '✗ ' : '') + msg;
    e.className = 'note ' + (kind || '');
  };
  const keyOf = v => (v == null || v === '') ? '(blank)' : String(v);
  const pad = n => String(n).padStart(2, '0');
  const fmtDate = ms => { const d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const sod = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const eod = ms => sod(ms) + 86399999;
  const show = v => v instanceof Date ? fmtDate(v.getTime()) : String(v);
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const mkSelect = (opts, value, onchange) => {
    const s = mk('select');
    opts.forEach(([v, l]) => { const o = mk('option', '', l); o.value = v; s.append(o); });
    s.value = value; s.onchange = () => onchange(s.value); return s;
  };
  const mkField = (label, control) => { const f = mk('div', 'field'); f.append(mk('span', '', label)); f.append(control); return f; };

  function normPin(v) {
    if (v == null) return null;
    let s = String(v).trim();
    if (/^\d+\.0+$/.test(s)) s = s.split('.')[0];
    s = s.replace(/\D/g, '');
    if (!s) return null;
    if (s.length < 6) s = s.padStart(6, '0');
    return s.length === 6 ? s : null;
  }

  function tableFromSheet(ws) {
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
    if (!aoa.length) return [];
    const look = Math.min(aoa.length, 15);
    const filled = r => (r || []).filter(v => v != null && v !== '').length;
    const cnt = aoa.slice(0, look).map(filled);
    const maxc = Math.max.apply(null, cnt);
    if (maxc === 0) return [];
    let h = 0;
    const cand = cnt.findIndex(c => c >= Math.max(2, 0.6 * maxc));
    if (cand > 0) {
      const strs = aoa[cand].filter(v => typeof v === 'string' && v.trim() !== '').length;
      if (strs >= 0.6 * cnt[cand]) h = cand;
    }
    const head = (aoa[h] || []).map((v, i) => (v == null || v === '') ? 'Column ' + (i + 1) : String(v).trim());
    const seen = {};
    head.forEach((n, i) => { if (seen[n]) { seen[n]++; head[i] = n + '_' + seen[n]; } else seen[n] = 1; });
    const rows = [];
    for (let i = h + 1; i < aoa.length; i++) {
      const r = aoa[i];
      if (!r || !r.some(v => v != null && v !== '')) continue;
      const o = {};
      head.forEach((n, j) => { o[n] = r[j] === undefined ? null : r[j]; });
      rows.push(o);
    }
    return rows;
  }

  function sheetsFromBuffer(buf) {
    const wb = XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: true });
    return wb.SheetNames.map(n => ({ name: n, rows: tableFromSheet(wb.Sheets[n]) })).filter(s => s.rows.length);
  }
  function readBuffer(file) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = e => res(e.target.result);
      r.onerror = () => rej(r.error);
      r.readAsArrayBuffer(file);
    });
  }
  async function fetchBuffer(url) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.arrayBuffer();
  }
  const firstSheetRows = buf => { const s = sheetsFromBuffer(buf); return s.length ? s[0].rows : []; };

  function loadMapsScript(key) {
    return new Promise((res, rej) => {
      if (window.google && google.maps && google.maps.Map) return res();
      window.gm_authFailure = () => {
        state.mapOk = false; updateSetupPill();
        setStatus('#mapStatus', 'Google rejected the API key.', 'err');
        $('#setupDrawer').classList.add('open');
      };
      const s = document.createElement('script');
      s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(key) + '&v=weekly';
      s.async = true;
      s.onload = () => res();
      s.onerror = () => rej(new Error('Could not reach Google Maps.'));
      document.head.appendChild(s);
    });
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    nextFrame(() => { renderQueued = false; render(); });
  }

  async function startMap() {
    const key = $('#key').value.trim();
    if (!key) { state.mapOk = false; updateSetupPill(); return setStatus('#mapStatus', 'No API key.', 'err'); }
    setStatus('#mapStatus', 'Loading map…');
    try { await loadMapsScript(key); } catch (e) { state.mapOk = false; updateSetupPill(); return setStatus('#mapStatus', e.message, 'err'); }
    if (!state.map) {
      const mapDiv = $('#map');
      state.map = new google.maps.Map(mapDiv, {
        center: { lat: 19.076, lng: 72.8777 }, zoom: 10, minZoom: 3,
        streetViewControl: false, mapTypeControl: false, fullscreenControl: true, clickableIcons: false
      });
      const ov = new google.maps.OverlayView();
      ov.onAdd = function () {}; ov.onRemove = function () {}; ov.draw = scheduleRender;
      ov.setMap(state.map); state.ov = ov;

      const cv = document.createElement('canvas');
      Object.assign(cv.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none', zIndex: '1' });
      mapDiv.appendChild(cv); state.canvas = cv;

      ['bounds_changed', 'zoom_changed', 'idle'].forEach(e => state.map.addListener(e, scheduleRender));
      state.map.addListener('idle', () => saveSettingsSoon());
      state.map.addListener('click', onMapClick);
      mapDiv.addEventListener('mousemove', onMouseMove);

      applyBasemap();
    }
    state.mapOk = true;
    setStatus('#mapStatus', 'Map ready.', 'ok');
    updateSetupPill();
    applyRestoreView();
    if (state.needFit && state.points.length) { state.needFit = false; fitToData(); }
    state.ver++; render();
  }

  function applyBasemap() {
    if (!state.map) return;
    const v = $('#basemap').value;
    state.map.setOptions({ mapTypeId: (v === 'gray' || v === 'dark') ? 'roadmap' : v, styles: STYLES[v] || null });
    state.ver++; render();
  }

  function buildLookup(rows) {
    const cols = Object.keys(rows[0] || {});
    const pc = cols.find(c => /pin|postal|zip/i.test(c));
    const la = cols.find(c => /^lat/i.test(c));
    const lo = cols.find(c => /^(lon|lng|long)/i.test(c));
    if (!pc || !la || !lo) throw new Error('Missing Pincode / Latitude / Longitude columns.');
    const acc = new Map();
    for (const r of rows) {
      const p = normPin(r[pc]); const a = parseFloat(r[la]); const b = parseFloat(r[lo]);
      if (!p || !isFinite(a) || !isFinite(b)) continue;
      if (a < 6 || a > 38 || b < 67 || b > 98) continue;
      const o = acc.get(p) || { a: 0, b: 0, n: 0 };
      o.a += a; o.b += b; o.n++; acc.set(p, o);
    }
    const m = new Map();
    state.latLngCache.clear();
    acc.forEach((o, p) => { m.set(p, [o.a / o.n, o.b / o.n]); });
    if (!m.size) throw new Error('No valid India pincodes found.');
    return m;
  }

  function lookupReady() {
    state.lookupOk = true;
    setStatus('#lookupStatus', state.lookup.size.toLocaleString() + ' pincodes loaded.', 'ok');
    updateSetupPill();
    reguessAll();
    refreshData();
  }

  function guessPinCol(cols, rows) {
    const hasLk = state.lookup.size > 0;
    let best = null, bs = -1;
    for (const c of cols) {
      let valid = 0, hit = 0, t = 0;
      for (let i = 0; i < Math.min(rows.length, 500); i++) {
        const v = rows[i][c]; if (v == null || v === '') continue;
        t++;
        const p = normPin(v);
        if (p) { valid++; if (hasLk && state.lookup.has(p)) hit++; }
      }
      let s = t ? (hasLk ? 2 * hit / t + 0.5 * valid / t : valid / t) : 0;
      if (/pin|postal|zip/i.test(c)) s += 0.75;
      if (s > bs) { bs = s; best = c; }
    }
    return best;
  }

  function profile(d, col) {
    let n = 0, nn = 0, nd = 0, mn = Infinity, mx = -Infinity, dmn = Infinity, dmx = -Infinity, capped = false;
    const u = new Set();
    for (const r of d.rows) {
      const v = r[col];
      if (v == null || v === '') continue;
      n++;
      if (typeof v === 'number' && isFinite(v)) { nn++; if (v < mn) mn = v; if (v > mx) mx = v; }
      else if (v instanceof Date && !isNaN(v)) { nd++; const t = v.getTime(); if (t < dmn) dmn = t; if (t > dmx) dmx = t; }
      if (!capped) { u.add(String(v)); if (u.size > 300) capped = true; }
    }
    if (!n) return null;
    const numeric = nn / n >= 0.9;
    const mkCat = () => {
      if (n < d.rows.length) u.add('(blank)');
      return { type: 'cat', numeric, all: [...u].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) };
    };
    if (numeric) return (!capped && u.size <= 12) ? mkCat() : { type: 'num', numeric, min: mn, max: mx };
    if (nd / n >= 0.9) return { type: 'date', numeric: false, min: dmn, max: dmx };
    if (capped) return { type: 'text', numeric: false };
    return mkCat();
  }

  function analyze(d) {
    d.filters = {}; d.numCols = []; d.colType = {};
    const blank = () => [{ a: '', b: '' }];
    if (d.pinCol) d.filters[d.pinCol] = { type: 'pin', ranges: blank(), conds: [], tag: 'pincodes' };
    for (const col of d.cols) {
      if (col === d.pinCol) continue;
      const info = profile(d, col); if (!info) continue;
      if (info.numeric) d.numCols.push(col);
      d.colType[col] = info.numeric ? 'num' : (info.type === 'date' ? 'date' : 'cat');
      let f;
      if (info.type === 'cat') f = { type: 'cat', all: info.all, sel: new Set(info.all) };
      else if (info.type === 'num') f = { type: 'num', min: info.min, max: info.max, ranges: blank(), conds: [] };
      else if (info.type === 'date') f = { type: 'date', dmin: info.min, dmax: info.max, ranges: blank(), conds: [] };
      else f = { type: 'text', ranges: blank(), conds: [] };
      f.tag = { cat: 'list', num: 'ranges', date: 'dates', text: 'text' }[info.type];
      d.filters[col] = f;
    }
  }

  // Turns the typed range/term rows of a filter into conditions. A row matches when any one condition matches (OR).
  function compileConds(f) {
    const out = [];
    for (const r of f.ranges) {
      const a = String(r.a || '').trim(), b = String(r.b || '').trim();
      if (f.type === 'text') { if (a) out.push(a.toLowerCase()); continue; }
      if (!a && !b) continue;
      if (f.type === 'num') {
        const lo = a === '' ? -Infinity : parseFloat(a), hi = b === '' ? Infinity : parseFloat(b);
        if (isNaN(lo) || isNaN(hi)) continue;
        out.push({ lo: Math.min(lo, hi), hi: Math.max(lo, hi) });
      } else if (f.type === 'date') {
        const lo = a ? new Date(a + 'T00:00:00').getTime() : -Infinity;
        const hi = b ? new Date(b + 'T23:59:59.999').getTime() : Infinity;
        if (isNaN(lo) || isNaN(hi)) continue;
        out.push({ lo: Math.min(lo, hi), hi: Math.max(lo, hi) });
      } else if (f.type === 'pin') {
        let da = a.replace(/\D/g, '').slice(0, 6), db = b.replace(/\D/g, '').slice(0, 6);
        if (da && !db) { out.push({ prefix: da }); continue; }
        if (!da && !db) continue;
        if (da && db && +da.padEnd(6, '0') > +db.padEnd(6, '0')) [da, db] = [db, da];
        out.push({ lo: da ? +da.padEnd(6, '0') : 0, hi: db ? +db.padEnd(6, '9') : 999999 });
      }
    }
    f.conds = out;
  }

  function isActive(f) {
    if (f.type === 'cat') return f.sel.size < f.all.length;
    if (f.conds) return f.conds.length > 0;
    return false;
  }

  function updateFilterBadge() {
    let cnt = 0;
    state.datasets.forEach(d => {
      Object.values(d.filters).forEach(f => { if (isActive(f)) cnt++; });
    });
    const b = $('#filterBadge');
    b.textContent = cnt;
    b.classList.toggle('on', cnt > 0);
  }

  function buildCat(f, body) {
    body.innerHTML = '<input type="search" class="q" placeholder="Filter values…"><div class="btns"><button type="button" data-a="all">Select All</button><button type="button" data-a="none">Clear</button><span class="cnt"></span></div><div class="list"></div>';
    const list = body.querySelector('.list'), q = body.querySelector('.q'), cnt = body.querySelector('.cnt');
    const items = f.all.map(v => {
      const lab = document.createElement('label'), cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = f.sel.has(v); cb.value = v;
      lab.append(cb, document.createTextNode(v)); list.append(lab);
      return { lab, cb, v };
    });
    const upd = () => { cnt.textContent = f.sel.size + ' / ' + f.all.length; };
    list.addEventListener('change', e => {
      if (e.target.type !== 'checkbox') return;
      e.target.checked ? f.sel.add(e.target.value) : f.sel.delete(e.target.value);
      upd(); refreshData();
    });
    q.addEventListener('input', () => {
      const s = q.value.toLowerCase();
      items.forEach(it => { it.lab.style.display = it.v.toLowerCase().includes(s) ? '' : 'none'; });
    });
    body.querySelectorAll('button').forEach(b => b.onclick = () => {
      const on = b.dataset.a === 'all';
      items.forEach(it => { if (it.lab.style.display === 'none') return; it.cb.checked = on; on ? f.sel.add(it.v) : f.sel.delete(it.v); });
      upd(); refreshData();
    });
    upd();
  }

  // Several ranges (or text terms) per column; a row passes if it matches ANY of them.
  function buildRanges(f, body) {
    body.innerHTML = '';
    const isText = f.type === 'text';
    if (f.type === 'pin') body.append(mk('p', 'help', 'Pincode alone = exact or prefix match (e.g. 110001, or 110 for all 110xxx). Both boxes = range (e.g. 110001 to 110099).'));
    const list = mk('div', 'rlist');
    const addBtn = mk('button', 'radd', isText ? '+ Add another term' : '+ Add another range');
    addBtn.type = 'button';
    body.append(list, addBtn);
    body.append(mk('p', 'help', isText ? 'Rows containing any of these terms are kept.' : 'Rows matching any of these ranges are kept.'));

    const changed = () => { compileConds(f); refreshData(); };
    const mkInput = (key, r, ph) => {
      const inp = mk('input');
      if (f.type === 'num') { inp.type = 'number'; inp.step = 'any'; }
      else if (f.type === 'date') { inp.type = 'date'; inp.min = fmtDate(f.dmin); inp.max = fmtDate(f.dmax); }
      else if (f.type === 'pin') { inp.type = 'text'; inp.inputMode = 'numeric'; inp.maxLength = 6; }
      else inp.type = 'search';
      if (ph) inp.placeholder = ph;
      inp.value = r[key];
      inp.oninput = () => { r[key] = inp.value; changed(); };
      return inp;
    };
    const draw = () => {
      list.innerHTML = '';
      f.ranges.forEach((r, i) => {
        const row = mk('div', isText ? 'range t' : 'range x');
        let pa = '', pb = '';
        if (f.type === 'num') { pa = 'min ' + nf.format(f.min); pb = 'max ' + nf.format(f.max); }
        else if (f.type === 'pin') { pa = 'From / prefix'; pb = 'To (optional)'; }
        if (isText) row.append(mkInput('a', r, 'Contains text…'));
        else row.append(mkInput('a', r, pa), mk('span', '', 'to'), mkInput('b', r, pb));
        const x = mk('button', '', '×'); x.type = 'button'; x.title = 'Remove';
        x.onclick = () => {
          f.ranges.splice(i, 1);
          if (!f.ranges.length) f.ranges.push({ a: '', b: '' });
          draw(); changed();
        };
        row.append(x);
        list.append(row);
      });
    };
    addBtn.onclick = () => {
      f.ranges.push({ a: '', b: '' }); draw();
      const ins = list.querySelectorAll('input'); if (ins.length) ins[isText ? ins.length - 1 : ins.length - 2].focus();
    };
    draw();
  }

  function buildSlicerUI(d) {
    if (d.slicerEl) d.slicerEl.remove();
    const wrap = mk('div'); d.slicerEl = wrap;
    const cols = Object.keys(d.filters);
    if (!cols.length) wrap.append(mk('p', 'note', 'No filterable columns found on this sheet.'));
    for (const col of cols) {
      const f = d.filters[col];
      const det = mk('details', 'sl');
      const sum = mk('summary');
      sum.append(mk('span', '', col), mk('small', '', f.tag));
      const body = mk('div', 'body');
      det.append(sum, body);
      if (f.type === 'cat') buildCat(f, body);
      else buildRanges(f, body);
      f.el = det; det.classList.toggle('on', isActive(f));
      wrap.append(det);
    }
    $('#slicers').innerHTML = '';
    $('#slicers').append(wrap);
  }

  function showSlicers() {
    state.datasets.forEach(d => { if (d.slicerEl) d.slicerEl.style.display = 'none'; });
    const fId = state.filterSheetId || (state.active ? state.active.id : null);
    const d = dsById(fId) || state.active;
    if (d) {
      if (!d.slicerEl) buildSlicerUI(d);
      else { $('#slicers').innerHTML = ''; $('#slicers').append(d.slicerEl); d.slicerEl.style.display = ''; }
    }
    $('#resetSlicers').style.display = d ? '' : 'none';
    updateFilterBadge();
  }

  function setPinCol(d, col) {
    d.pinCol = col;
    d.pins = d.rows.map(r => normPin(r[col]));
    d.matched = state.lookup.size ? d.pins.reduce((a, p) => a + (p && state.lookup.has(p) ? 1 : 0), 0) : null;
  }

  function autoLayers() {
    const good = state.datasets.filter(d => d.matched == null || d.matched > 0);
    const pick = (good.length ? good : state.datasets).slice(0, 2);
    state.layers = [];
    const ramps = pick.length === 1 ? ['warm'] : ['warm', 'cool'];
    pick.forEach((d, i) => state.layers.push(newLayer({ ds: d.id, ramp: ramps[i] })));
    state.layersTouched = false;
  }

  function reguessAll() {
    if (!state.datasets.length) return;
    state.datasets.forEach(d => {
      if (!d.pinManual) {
        const g = guessPinCol(d.cols, d.rows);
        if (g !== d.pinCol) { setPinCol(d, g); analyze(d); if (d.slicerEl) { d.slicerEl.remove(); d.slicerEl = null; } return; }
      }
      setPinCol(d, d.pinCol);
    });
    const good = state.datasets.find(d => d.matched > 0);
    if (!state.activeTouched && good) state.active = good;
    if (!state.filterSheetId && state.active) state.filterSheetId = state.active.id;
    if (!state.layersTouched) autoLayers();
    syncDataControls(); showSlicers(); renderLayerUI(); renderInfoUI();
  }

  function syncDataControls() {
    const hasData = state.datasets.length > 0;
    $('#sheetConfig').style.display = hasData ? 'block' : 'none';
    $('#popupSection').style.display = hasData ? 'block' : 'none';
    $('#sheetRow').style.display = multi() ? 'block' : 'none';

    const ss = $('#sheetSel'); ss.innerHTML = '';
    state.datasets.forEach(d => { const o = mk('option', '', d.name + ' (' + d.rows.length.toLocaleString() + ' rows)'); o.value = d.id; ss.append(o); });
    if (state.active) ss.value = state.active.id;

    const ps = $('#pinCol'); ps.innerHTML = '';
    if (state.active) {
      state.active.cols.forEach(c => { const o = mk('option', '', c); o.value = c; ps.append(o); });
      ps.value = state.active.pinCol;
    }

    const filterSheetRow = $('#filterSheetRow');
    filterSheetRow.style.display = multi() ? 'block' : 'none';
    const filtS = $('#filterSheetSel');
    filtS.innerHTML = '';
    state.datasets.forEach(d => { const o = mk('option', '', d.name); o.value = d.id; filtS.append(o); });
    if (!state.filterSheetId && state.active) state.filterSheetId = state.active.id;
    if (state.filterSheetId) filtS.value = state.filterSheetId;

    syncPivotSel();
    showSlicers();
  }

  function syncPivotSel() {
    const sel = $('#pivotSel'); if (!sel) return; sel.innerHTML = '';
    const off = mk('option', '', 'Off (no grouping)'); off.value = ''; sel.append(off);
    state.datasets.forEach(d => d.cols.forEach(c => {
      const o = mk('option', '', (multi() ? d.name + ' · ' : '') + c + (c === d.pinCol ? ' (pincode)' : ''));
      o.value = d.id + '|' + c; sel.append(o);
    }));
    const pd = dsById(state.pivotSheet);
    if (!pd || !pd.cols.includes(state.pivotCol)) { state.pivotSheet = null; state.pivotCol = null; }
    sel.value = state.pivotSheet ? state.pivotSheet + '|' + state.pivotCol : '';
  }

  function ingestSheets(sheets) {
    const ds = sheets.filter(s => s.rows.length).map((s, i) => {
      const d = {
        id: i + 1, name: s.name, rows: s.rows, cols: Object.keys(s.rows[0]),
        pins: [], pinCol: null, filters: {}, numCols: [], colType: {},
        groups: new Map(), unm: new Map(), kept: 0, noPin: 0, slicerEl: null, infoFields: []
      };
      d.pinCol = guessPinCol(d.cols, d.rows); setPinCol(d, d.pinCol); analyze(d);
      return d;
    });
    if (!ds.length) throw new Error('No sheet with rows found.');
    state.datasets = ds; state.activeTouched = false;
    state.active = ds.find(d => d.matched > 0) || ds[0];
    state.filterSheetId = state.active.id;

    // Auto-pick a primary (grouping) column only when one clearly looks like it; otherwise leave it off.
    state.pivotSheet = null;
    state.pivotCol = null;
    for (const d of ds) {
      const pColMatch = d.cols.find(c => c !== d.pinCol && /primary|store|dealer|shop|name/i.test(c));
      if (pColMatch) { state.pivotSheet = d.id; state.pivotCol = pColMatch; break; }
    }

    autoLayers(); state.needFit = true;
    syncDataControls(); showSlicers(); renderLayerUI(); renderInfoUI();
    const total = ds.reduce((a, d) => a + d.rows.length, 0);
    setStatus('#dataStatus', total.toLocaleString() + ' rows loaded across ' + ds.length + ' sheet(s).', 'ok');
    refreshData();
  }

  async function loadData(file) {
    setStatus('#dataStatus', 'Reading ' + file.name + '…');
    let buf;
    try { buf = await readBuffer(file); ingestSheets(sheetsFromBuffer(buf)); }
    catch (e) { setStatus('#dataStatus', 'Could not read file: ' + e.message, 'err'); return; }
    // Remember this file so the page reopens with it next time.
    session.fileName = file.name;
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    try {
      await idb.set('file', { name: file.name, size: file.size, savedAt: Date.now(), buf });
      $('#clearSession').style.display = '';
    } catch (e) {
      console.warn('Could not save file for next visit:', e);
      setStatus('#dataStatus', 'Loaded, but this browser could not save the file for next time.', 'err');
    }
    saveSettings();
  }

  let layerSeq = 0;
  function newLayer(over) {
    const usedR = state.layers.map(l => l.ramp), usedS = state.layers.map(l => l.shape);
    const ramp = NEXT_RAMPS.find(p => !usedR.includes(p)) || 'warm';
    const shape = SHAPES.find(s => !usedS.includes(s)) || 'circle';
    const ds = state.datasets.length ? state.datasets[state.layers.length % state.datasets.length].id : null;
    return Object.assign({
      id: ++layerSeq, ds, measure: '__count', agg: 'sum', ramp, shape,
      heat: true, dots: 'ring', scale: 'linear', ovl: 'max', visible: true,
      pts: [], min: 0, max: 0, _offCanvas: null
    }, over);
  }

  const AGG_NAMES = { sum: 'Total of ', avg: 'Average of ', max: 'Highest ' };
  function labelOf(L) {
    const d = dsOf(L);
    const base = L.measure === '__count' ? 'Row count' : AGG_NAMES[L.agg] + L.measure;
    return (d && multi() ? d.name + ' · ' : '') + base;
  }

  function layerCalc(L, idx) {
    if (L.measure === '__count') return idx.length;
    const d = dsOf(L); if (!d) return 0;
    let sum = 0, vn = 0, mx = -Infinity;
    for (let k = 0; k < idx.length; k++) {
      const v = d.rows[idx[k]][L.measure];
      if (typeof v === 'number' && isFinite(v)) { sum += v; vn++; if (v > mx) mx = v; }
    }
    if (L.agg === 'sum') return sum;
    if (L.agg === 'avg') return vn ? sum / vn : 0;
    return vn ? mx : 0;
  }

  function renderLayerUI() {
    const host = $('#layers'); host.innerHTML = '';
    state.layers.forEach(L => {
      let d = dsOf(L);
      if (!d && state.datasets.length) { d = state.datasets[0]; L.ds = d.id; }

      const measures = [['__count', 'Row count (Frequency)']];
      if (d) d.cols.forEach(c => measures.push([c, c]));
      if (L.measure !== '__count' && (!d || !d.cols.includes(L.measure))) L.measure = '__count';

      const card = mk('div', 'lcard');
      const head = mk('div', 'lhead');
      const vis = mk('input'); vis.type = 'checkbox'; vis.checked = L.visible; vis.title = 'Toggle layer visibility';
      vis.onchange = () => { L.visible = vis.checked; restyle(); };
      const title = mk('b', '', labelOf(L));
      const pos = state.layers.indexOf(L);
      const up = mk('button', '', '↑'); up.disabled = pos === 0;
      up.onclick = () => { state.layersTouched = true; state.layers.splice(pos, 1); state.layers.splice(pos - 1, 0, L); renderLayerUI(); restyle(); };
      const dn = mk('button', '', '↓'); dn.disabled = pos === state.layers.length - 1;
      dn.onclick = () => { state.layersTouched = true; state.layers.splice(pos, 1); state.layers.splice(pos + 1, 0, L); renderLayerUI(); restyle(); };
      const rm = mk('button', '', '×'); rm.disabled = state.layers.length <= 1;
      rm.onclick = () => { state.layersTouched = true; state.layers = state.layers.filter(x => x !== L); renderLayerUI(); restyle(); };
      head.append(vis, title);
      if (state.layers.length > 1) head.append(up, dn);
      head.append(rm);
      card.append(head);

      const note = mk('p', 'help err'); note.style.display = 'none'; L.noteEl = note; card.append(note);

      if (multi()) {
        const sh = mkSelect(state.datasets.map(x => [x.id, x.name]), L.ds, v => {
          state.layersTouched = true; L.ds = +v; L.measure = '__count'; renderLayerUI(); refreshData();
        });
        card.append(mkField('Sheet', sh));
      }

      const sa = mkSelect([['sum', 'Sum'], ['avg', 'Average'], ['max', 'Max']], L.agg, v => { L.agg = v; title.textContent = labelOf(L); refreshData(); });
      sa.disabled = L.measure === '__count';
      const sm = mkSelect(measures, L.measure, v => { state.layersTouched = true; L.measure = v; sa.disabled = v === '__count'; title.textContent = labelOf(L); refreshData(); });
      const two = mk('div', 'two');
      two.append(mkField('Metric', sm), mkField('Aggregation', sa));
      card.append(two);

      const swatch = mk('div', 'swatch'); swatch.style.background = RAMPS[L.ramp].css;
      const sp = mkSelect(Object.entries(RAMPS).map(([k, r]) => [k, r.name]), L.ramp, v => { L.ramp = v; swatch.style.background = RAMPS[v].css; restyle(); });
      const colorField = mkField('Color Palette', sp); colorField.append(swatch);
      card.append(colorField);

      const pills = mk('div', 'pills');
      const heatLbl = mk('label', 'pill-toggle');
      const heatCb = mk('input'); heatCb.type = 'checkbox'; heatCb.checked = L.heat !== false;
      heatCb.onchange = () => { L.heat = heatCb.checked; restyle(); };
      heatLbl.append(heatCb, document.createTextNode('Heatmap Glow'));

      const dotLbl = mk('label', 'pill-toggle');
      const dotCb = mk('input'); dotCb.type = 'checkbox'; dotCb.checked = L.dots !== 'off';
      dotCb.onchange = () => { L.dots = dotCb.checked ? 'ring' : 'off'; restyle(); };
      dotLbl.append(dotCb, document.createTextNode('Pincode Dots'));
      pills.append(heatLbl, dotLbl);
      card.append(pills);

      const adv = mk('details', 'plain');
      adv.append(mk('summary', '', 'Advanced layer options'));
      const ss = mkSelect([['linear', 'Linear'], ['sqrt', 'Square root'], ['log', 'Logarithmic']], L.scale, v => { L.scale = v; restyle(); });
      const so = mkSelect([['max', 'Independent (Max)'], ['sum', 'Additive (Stacked)']], L.ovl, v => { L.ovl = v; restyle(); });
      const advTwo1 = mk('div', 'two');
      advTwo1.append(mkField('Scale', ss), mkField('Overlap Mode', so));

      const sd = mkSelect([['ring', 'Proportional Ring'], ['fill', 'Solid Dot'], ['off', 'Hidden']], L.dots, v => { L.dots = v; dotCb.checked = (v !== 'off'); restyle(); });
      const shapeSel = mkSelect(SHAPES.map(s => [s, SHAPE_ICON[s] + ' ' + s]), L.shape, v => { L.shape = v; restyle(); });
      const advTwo2 = mk('div', 'two');
      advTwo2.append(mkField('Dot Style', sd), mkField('Dot Shape', shapeSel));
      adv.append(advTwo1, advTwo2);
      card.append(adv);

      host.append(card);
    });
  }

  const AGG_OPTS = {
    num:  [['sum', 'Total'], ['avg', 'Average'], ['min', 'Lowest'], ['max', 'Highest'], ['count', 'Count'], ['distinct', 'Distinct'], ['top', 'Most common']],
    date: [['latest', 'Latest'], ['earliest', 'Earliest'], ['count', 'Count']],
    cat:  [['top', 'Most common'], ['list', 'List values'], ['distinct', 'Distinct'], ['count', 'Count']]
  };
  const aggLabel = (f, d) => (AGG_OPTS[(d && d.colType[f.col]) || 'cat'].find(a => a[0] === f.agg) || [0, f.agg])[1];
  const defaultAgg = (d, col) => ({ num: 'sum', date: 'latest', cat: 'top' }[d.colType[col] || 'cat']);

  function renderInfoUI() {
    const host = $('#infoFields'); host.innerHTML = '';
    const d = state.active;
    if (!d) return;
    d.infoFields = d.infoFields.filter(f => d.colType[f.col]);
    d.infoFields.forEach((f, i) => {
      const row = mk('div', 'frow');
      const sc = mkSelect(d.cols.map(c => [c, c]), f.col, v => { f.col = v; f.agg = defaultAgg(d, v); renderInfoUI(); refreshCard(); });
      const sa = mkSelect(AGG_OPTS[d.colType[f.col] || 'cat'], f.agg, v => { f.agg = v; refreshCard(); });
      const x = mk('button', '', '×'); x.title = 'Remove field';
      x.onclick = () => { d.infoFields.splice(i, 1); renderInfoUI(); refreshCard(); };
      row.append(sc, sa, x);
      host.append(row);
    });
  }

  function fieldValue(f, idx, d) {
    const vals = [];
    for (let k = 0; k < idx.length; k++) {
      const v = d.rows[idx[k]][f.col];
      if (v != null && v !== '') vals.push(v);
    }
    if (!vals.length) return '—';
    const nums = () => vals.filter(v => typeof v === 'number' && isFinite(v));
    const aggType = f.agg || 'top';

    switch (aggType) {
      case 'sum': { const n = nums(); return n.length ? nf.format(n.reduce((a, b) => a + b, 0)) : '—'; }
      case 'avg': { const n = nums(); return n.length ? nf.format(n.reduce((a, b) => a + b, 0) / n.length) : '—'; }
      case 'min': { const n = nums(); return n.length ? nf.format(Math.min.apply(null, n)) : '—'; }
      case 'max': { const n = nums(); return n.length ? nf.format(Math.max.apply(null, n)) : '—'; }
      case 'count': return nf.format(vals.length);
      case 'distinct': return nf.format(new Set(vals.map(show)).size);
      case 'earliest': case 'latest': {
        const t = vals.filter(v => v instanceof Date).map(v => v.getTime());
        if (!t.length) return '—';
        return fmtDate(aggType === 'earliest' ? Math.min.apply(null, t) : Math.max.apply(null, t));
      }
      case 'list': {
        const u = [...new Set(vals.map(show))];
        return u.slice(0, 6).join(', ') + (u.length > 6 ? ' … (+' + (u.length - 6) + ' more)' : '');
      }
      default: {
        const c = new Map();
        vals.forEach(v => { const k = show(v); c.set(k, (c.get(k) || 0) + 1); });
        let bk = '', bc = 0; c.forEach((n, k) => { if (n > bc) { bc = n; bk = k; } });
        return c.size === 1 ? bk : bk + ' (' + bc + ' of ' + vals.length + ')';
      }
    }
  }

  function describe(o) {
    const lines = ['Pincode ' + o.pin];

    const pSheetId = state.pivotSheet, pCol = state.pivotCol;
    if (pSheetId && pCol) {
      const pd = dsById(pSheetId), pg = pd && o.per[pSheetId];
      if (pg) {
        const pivotGroups = new Map();
        pg.idx.forEach(i => {
          const pVal = pd.rows[i][pCol];
          const key = (pVal != null && pVal !== '') ? String(pVal).trim() : '(blank)';
          if (!pivotGroups.has(key)) pivotGroups.set(key, []);
          pivotGroups.get(key).push(i);
        });
        pivotGroups.forEach((indices, pKey) => {
          const block = mk('div');
          Object.assign(block.style, {
            marginTop: '8px', padding: '8px',
            background: 'rgba(255,255,255,0.04)', borderRadius: '6px',
            border: '1px solid var(--line)'
          });
          const title = mk('div', '', (multi() ? pd.name + ' · ' : '') + pKey);
          Object.assign(title.style, { fontWeight: '700', marginBottom: '4px', color: '#fff' });
          block.appendChild(title);

          pd.infoFields.forEach(f => {
            if (f.col === pCol) return;
            const valLine = mk('div', '', f.col + ': ' + fieldValue(f, indices, pd));
            Object.assign(valLine.style, { fontSize: '11.5px', color: 'var(--muted)' });
            block.appendChild(valLine);
          });
          lines.push(block);
        });
      }
    }

    state.datasets.forEach(d => {
      if (pSheetId && d.id === pSheetId) return;
      const g = o.per[d.id];
      if (!g) return;
      d.infoFields.forEach(f => {
        lines.push((multi() ? d.name + ' · ' : '') + f.col + ' (' + aggLabel(f, d) + '): ' + fieldValue(f, g.idx, d));
      });
    });

    if (lines.length === 1) lines.push('Click "+ Add metric column" in Tab 1 to show details.');
    return lines;
  }

  function hitAt(x, y) {
    for (let i = state.hits.length - 1; i >= 0; i--) {
      const h = state.hits[i], dx = h.x - x, dy = h.y - y;
      if (dx * dx + dy * dy <= h.r * h.r) return h;
    }
    return null;
  }

  function setCursor(on) {
    if (!state.map || state.cursor === on) return;
    state.cursor = on;
    state.map.setOptions({ draggableCursor: on ? 'pointer' : null });
  }

  function onMouseMove(e) {
    if (e.buttons) return;
    const rect = $('#map').getBoundingClientRect();
    setCursor(!!hitAt(e.clientX - rect.left, e.clientY - rect.top));
  }

  function showCard(o) {
    state.pinnedPin = o.pin;
    const lines = describe(o);
    $('#cardTitle').textContent = lines[0];
    const body = $('#cardBody'); body.innerHTML = '';
    lines.slice(1).forEach(t => body.append(t instanceof HTMLElement ? t : mk('div', '', t)));
    $('#card').style.display = 'block';
  }

  function closeCard() { state.pinnedPin = null; $('#card').style.display = 'none'; }

  function refreshCard() {
    const o = state.pinnedPin && state.pointByPin.get(state.pinnedPin);
    if (o) showCard(o); else closeCard();
  }

  function onMapClick(e) {
    if (!state.ov || !e || !e.latLng) return;
    const proj = state.ov.getProjection(); if (!proj) return;
    const p = proj.fromLatLngToContainerPixel(e.latLng); if (!p) return;
    const hit = hitAt(p.x, p.y), o = hit && state.pointByPin.get(hit.pin);
    if (o) showCard(o); else closeCard();
  }

  function activeTests(d) {
    const tests = [];
    for (const [col, f] of Object.entries(d.filters)) {
      if (!isActive(f)) continue;
      const cs = f.conds;
      if (f.type === 'cat') tests.push(r => f.sel.has(keyOf(r[col])));
      else if (f.type === 'pin') tests.push((r, i) => {
        const p = d.pins[i]; if (!p) return false;
        const n = +p;
        return cs.some(c => c.prefix ? p.startsWith(c.prefix) : n >= c.lo && n <= c.hi);
      });
      else if (f.type === 'num') tests.push(r => { const v = r[col]; return typeof v === 'number' && cs.some(c => v >= c.lo && v <= c.hi); });
      else if (f.type === 'date') tests.push(r => { const v = r[col]; if (!(v instanceof Date)) return false; const t = v.getTime(); return cs.some(c => t >= c.lo && t <= c.hi); });
      else if (f.type === 'text') tests.push(r => { const s = String(r[col] == null ? '' : r[col]).toLowerCase(); return cs.some(q => s.includes(q)); });
    }
    return tests;
  }

  function groupRows() {
    for (const d of state.datasets) {
      const tests = activeTests(d);
      const g = new Map(), unm = new Map();
      let kept = 0, noPin = 0;
      for (let i = 0; i < d.rows.length; i++) {
        const r = d.rows[i];
        let ok = true;
        for (let k = 0; k < tests.length; k++) { if (!tests[k](r, i)) { ok = false; break; } }
        if (!ok) continue;
        kept++;
        const p = d.pins[i];
        if (!p) { noPin++; continue; }
        const ll = state.lookup.get(p);
        if (!ll) { unm.set(p, (unm.get(p) || 0) + 1); continue; }
        let o = g.get(p);
        if (!o) { o = { pin: p, lat: ll[0], lng: ll[1], n: 0, idx: [] }; g.set(p, o); }
        o.n++; o.idx.push(i);
      }
      d.groups = g; d.unm = unm; d.kept = kept; d.noPin = noPin;
      Object.values(d.filters).forEach(f => { if (f.el) f.el.classList.toggle('on', isActive(f)); });
    }
    updateFilterBadge();

    const u = new Map();
    state.datasets.forEach(d => d.groups.forEach((o, p) => {
      let x = u.get(p);
      if (!x) { x = { pin: p, lat: o.lat, lng: o.lng, per: {} }; u.set(p, x); }
      x.per[d.id] = o;
    }));
    state.pointByPin = u; state.points = [...u.values()];
    paintStats();
    $('#empty').style.display = (state.datasets.length && state.lookup.size && state.map) ? 'none' : 'flex';
  }

  function paintStats() {
    const unmAll = [];
    state.datasets.forEach(d => d.unm.forEach((c, p) => unmAll.push([d.name, p, c])));
    unmAll.sort((a, b) => b[2] - a[2]);
    state.unmatched = unmAll;
    $('#unmCount').textContent = unmAll.length;
    $('#unmBox').style.display = unmAll.length ? '' : 'none';
    $('#unmList').textContent = unmAll.slice(0, 200).map(([n, p, c]) => (multi() ? n + ': ' : '') + p + ' (' + c + ' rows)').join('\n');
  }

  function buildLayerData() {
    for (const L of state.layers) {
      const pts = []; let mn = Infinity, mx = 0;
      const d = dsOf(L);
      if (d) d.groups.forEach((o, pin) => {
        const v = layerCalc(L, o.idx);
        if (v > 0) { pts.push({ pin, lat: o.lat, lng: o.lng, wx: mercX(o.lng), wy: mercY(o.lat), q: v }); if (v > mx) mx = v; if (v < mn) mn = v; }
      });
      L.pts = pts; L.min = pts.length ? mn : 0; L.max = mx;
    }
  }

  function paintLayerNotes() {
    state.layers.forEach(L => {
      if (!L.noteEl) return;
      const d = dsOf(L); let msg = '';
      if (d && d.groups.size === 0) msg = 'No matching pincodes found on "' + d.name + '".';
      else if (d && !L.pts.length) msg = 'All values are 0 or empty for this metric.';
      L.noteEl.textContent = msg; L.noteEl.style.display = msg ? '' : 'none';
    });
  }

  function paintLegend() {
    const host = $('#legend'); host.innerHTML = '';
    state.layers.filter(L => L.visible).forEach(L => {
      const row = mk('div', 'lrow');
      const t = mk('div', 'lt');
      t.append(mk('span', '', labelOf(L)), mk('span', '', L.dots !== 'off' ? SHAPE_ICON[L.shape] : ''));
      const bar = mk('div', 'bar'); bar.style.background = RAMPS[L.ramp].css;
      const lg = mk('div', 'lg');
      if (L.pts.length) [0, .25, .5, .75, 1].forEach(x => lg.append(mk('span', '', nf1.format(unnorm(x, L.scale, L.max)))));
      else lg.append(mk('span', '', 'No data loaded'));
      row.append(t, bar, lg);
      if (L.pts.length) row.append(mk('div', 'ln', L.pts.length.toLocaleString() + ' pincodes · Max: ' + nf1.format(L.max)));
      host.append(row);
    });
  }

  function getStamp() {
    if (!state.stampCanvas) {
      const sc = document.createElement('canvas');
      sc.width = sc.height = 256;
      const sctx = sc.getContext('2d');
      const g = sctx.createRadialGradient(128, 128, 0, 128, 128, 128);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      sctx.fillStyle = g;
      sctx.fillRect(0, 0, 256, 256);
      state.stampCanvas = sc;
    }
    return state.stampCanvas;
  }

  // The glow is a smooth blur, so when the radius is large (zoomed in) it is rendered on a smaller
  // off-screen canvas and scaled up. This keeps the per-pixel colouring pass cheap at every zoom.
  function heatCanvas(L, rp, w, h, op, T) {
    const s = clamp(32 / rp, 0.25, 1);
    const ow = Math.max(1, Math.ceil(w * s)), oh = Math.max(1, Math.ceil(h * s));
    if (!L._offCanvas) L._offCanvas = document.createElement('canvas');
    const off = L._offCanvas;
    if (off.width !== ow) off.width = ow;
    if (off.height !== oh) off.height = oh;
    const x = off.getContext('2d', { willReadFrequently: true });
    x.globalCompositeOperation = 'source-over';
    x.fillStyle = '#000';
    x.fillRect(0, 0, ow, oh);
    x.globalCompositeOperation = L.ovl === 'sum' ? 'lighter' : 'lighten';

    const stamp = getStamp(), r = rp * s, diam = r * 2;
    const ax = T.sx * s, bx = T.ox * s, ay = T.sy * s, by = T.oy * s;
    for (const d of L.pts) {
      const px = d.wx * ax + bx, py = d.wy * ay + by;
      if (px < -r || px > ow + r || py < -r || py > oh + r) continue;
      const intensity = clamp(norm(d.q, L.scale, L.max), 0, 1);
      if (intensity <= 0) continue;
      x.globalAlpha = intensity;
      x.drawImage(stamp, px - r, py - r, diam, diam);
    }
    x.globalAlpha = 1;

    const img = x.getImageData(0, 0, ow, oh), px = img.data, lut = RAMPS[L.ramp].lut;
    for (let i = 0; i < px.length; i += 4) {
      const j = px[i] * 4;
      if (j === 0) { px[i + 3] = 0; continue; }
      px[i] = lut[j]; px[i + 1] = lut[j + 1]; px[i + 2] = lut[j + 2]; px[i + 3] = lut[j + 3] * op;
    }
    x.globalCompositeOperation = 'source-over';
    x.putImageData(img, 0, 0);
    return { canvas: off, dw: ow / s, dh: oh / s };
  }

  // Adds one shape as a sub-path, so a whole layer can be filled/stroked in a single call.
  function addShape(ctx, shape, x, y, r) {
    if (shape === 'square') ctx.rect(x - r, y - r, 2 * r, 2 * r);
    else if (shape === 'diamond') { const k = r * 1.3; ctx.moveTo(x, y - k); ctx.lineTo(x + k, y); ctx.lineTo(x, y + k); ctx.lineTo(x - k, y); ctx.closePath(); }
    else if (shape === 'triangle') { ctx.moveTo(x, y - r * 1.25); ctx.lineTo(x + r * 1.15, y + r * 0.95); ctx.lineTo(x - r * 1.15, y + r * 0.95); ctx.closePath(); }
    else { ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 6.2832); }
  }

  function drawDots(ctx, L, T, w, h) {
    const ramp = RAMPS[L.ramp], hits = state.hits, shape = L.shape;
    const each = fn => {
      for (const d of L.pts) {
        const x = d.wx * T.sx + T.ox, y = d.wy * T.sy + T.oy;
        if (x < -20 || x > w + 20 || y < -20 || y > h + 20) continue;
        fn(d, x, y);
      }
    };

    if (L.heat === false || L.dots === 'ring') {
      // Same colours for every dot of the layer: build one path, stroke/fill it once.
      ctx.beginPath();
      each((d, x, y) => {
        const r = L.heat === false ? 6 : 3 + 9 * Math.sqrt(clamp(d.q / L.max, 0, 1));
        addShape(ctx, shape, x, y, r);
        hits.push({ x, y, r: Math.max(r + 2, 7), pin: d.pin });
      });
      if (L.heat === false && L.dots !== 'ring') {
        ctx.fillStyle = '#eab308'; ctx.fill();
        ctx.lineWidth = 1.5; ctx.strokeStyle = '#000'; ctx.stroke();
      } else if (L.heat === false) {
        ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.stroke();
        ctx.lineWidth = 2; ctx.strokeStyle = '#eab308'; ctx.stroke();
      } else {
        ctx.lineWidth = 3.4; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.stroke();
        ctx.lineWidth = 1.8; ctx.strokeStyle = 'rgb(' + ramp.accent.join(',') + ')'; ctx.stroke();
      }
      return;
    }

    // Solid dots coloured by value: group by colour (low values first, so high values sit on top).
    const buckets = [];
    each((d, x, y) => {
      const k = Math.round(255 * clamp(norm(d.q, L.scale, L.max), 0, 1));
      (buckets[k] || (buckets[k] = [])).push(x, y, d.pin);
    });
    ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(15,17,21,.9)';
    for (let k = 0; k < buckets.length; k++) {
      const b = buckets[k]; if (!b) continue;
      const j = k * 4;
      ctx.beginPath();
      for (let i = 0; i < b.length; i += 3) {
        addShape(ctx, shape, b[i], b[i + 1], 5);
        hits.push({ x: b[i], y: b[i + 1], r: 7, pin: b[i + 2] });
      }
      ctx.fillStyle = 'rgb(' + ramp.lut[j] + ',' + ramp.lut[j + 1] + ',' + ramp.lut[j + 2] + ')';
      ctx.fill(); ctx.stroke();
    }
  }

  // Call when anything other than the map view changes what should be drawn.
  function invalidate() { state.ver++; scheduleRender(); }

  // Two reference points inside India give the linear world -> screen-pixel mapping for this frame,
  // replacing one Google projection call per pincode with simple arithmetic.
  const REF_A = { lat: 8, lng: 68 }, REF_B = { lat: 36, lng: 97 };
  function viewTransform(proj) {
    if (!state.refA) {
      state.refA = new google.maps.LatLng(REF_A.lat, REF_A.lng);
      state.refB = new google.maps.LatLng(REF_B.lat, REF_B.lng);
    }
    const a = proj.fromLatLngToContainerPixel(state.refA), b = proj.fromLatLngToContainerPixel(state.refB);
    if (!a || !b) return null;
    const ax = mercX(REF_A.lng), ay = mercY(REF_A.lat), bx = mercX(REF_B.lng), by = mercY(REF_B.lat);
    const sx = (b.x - a.x) / (bx - ax), sy = (b.y - a.y) / (by - ay);
    if (!isFinite(sx) || !isFinite(sy) || !sx || !sy) return null;
    return { sx, ox: a.x - ax * sx, sy, oy: a.y - ay * sy };
  }

  function render() {
    if (!state.map || !state.ov || !state.canvas) return;
    const proj = state.ov.getProjection(); if (!proj) return;
    const div = state.map.getDiv(), w = div.clientWidth, h = div.clientHeight;
    if (!w || !h) return;
    const T = viewTransform(proj); if (!T) return;

    // Several map events fire for the same view (bounds_changed, idle, draw); skip repeat work.
    const key = [w, h, T.sx, T.ox, T.sy, T.oy, state.ver].join('|');
    if (key === state.lastKey) return;
    state.lastKey = key;

    state.hits = [];
    const cv = state.canvas;
    if (cv.width !== w) cv.width = w;
    if (cv.height !== h) cv.height = h;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    const km = +$('#radius').value, op = +$('#opacity').value;
    const c = state.map.getCenter(), lat = c ? c.lat() : 19.076;
    const mpp = 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.abs(T.sx);
    const rp = Math.max(6, km * 1000 / mpp);

    const mapType = $('#basemap').value;
    ctx.globalCompositeOperation = (mapType === 'dark' || mapType === 'gray' || mapType === 'satellite') ? 'screen' : 'multiply';
    const order = state.layers.filter(L => L.visible && L.pts.length).reverse();
    order.forEach(L => {
      if (L.heat === false) return;
      const hc = heatCanvas(L, rp, w, h, op, T);
      ctx.drawImage(hc.canvas, 0, 0, hc.dw, hc.dh);
    });

    ctx.globalCompositeOperation = 'source-over';
    order.forEach(L => { if (L.dots !== 'off') drawDots(ctx, L, T, w, h); });
  }

  function fitToData() {
    if (!state.map || !state.points.length) return;
    let a = 90, b = -90, c = 180, e = -180;
    state.points.forEach(p => { a = Math.min(a, p.lat); b = Math.max(b, p.lat); c = Math.min(c, p.lng); e = Math.max(e, p.lng); });
    if (b - a < 0.02 && e - c < 0.02) { state.map.setCenter({ lat: (a + b) / 2, lng: (c + e) / 2 }); state.map.setZoom(12); return; }
    const bnd = new google.maps.LatLngBounds();
    bnd.extend({ lat: a, lng: c }); bnd.extend({ lat: b, lng: e });
    state.map.fitBounds(bnd, 40);
  }

  function jumpToPincode() {
    const pin = normPin($('#pinJump').value);
    if (!pin) return;
    const o = state.pointByPin.get(pin);
    const ll = state.lookup.get(pin);
    if (o && state.map) {
      state.map.setCenter({ lat: o.lat, lng: o.lng });
      state.map.setZoom(Math.max(state.map.getZoom(), 13));
      showCard(o);
    } else if (ll && state.map) {
      state.map.setCenter({ lat: ll[0], lng: ll[1] });
      state.map.setZoom(13);
    }
  }

  function restyle() { paintLegend(); invalidate(); }

  const refreshData = debounce(() => {
    groupRows(); buildLayerData(); paintLayerNotes(); paintLegend(); refreshCard();
    if (state.needFit && state.map && state.points.length) { state.needFit = false; fitToData(); }
    invalidate();
  }, 90);

  state.layers = [newLayer()];
  renderLayerUI();

  const dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
  dz.addEventListener('drop', e => {
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadData(f);
  });

  $('#addLayer').onclick = () => { state.layersTouched = true; state.layers.push(newLayer()); renderLayerUI(); refreshData(); };
  $('#addField').onclick = () => {
    const d = state.active;
    if (!d) return;
    const col = Object.keys(d.colType)[0];
    if (!col) return;
    d.infoFields.push({ col, agg: defaultAgg(d, col) });
    renderInfoUI();
    refreshCard();
  };

  // Download Sample Template Button Handler: serves the static pincode_template.xlsx (no generated data)
  $('#dlTemplate').onclick = async () => {
    const save = href => {
      const a = document.createElement('a');
      a.href = href;
      a.download = 'pincode_template.xlsx';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    };
    try {
      const r = await fetch('pincode_template.xlsx', { cache: 'no-cache' });
      if (!r.ok) throw new Error(r.status);
      const url = URL.createObjectURL(await r.blob());
      save(url);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      save('pincode_template.xlsx'); // fallback (e.g. opened via file://)
    }
  };

  // Download PNG (free): captures the current tab via the browser's screen-capture prompt,
  // then crops to the map area. Includes the real basemap, heat layers, dots and legend.
  $('#dlPng').onclick = async () => {
    const md = navigator.mediaDevices;
    if (!md || !md.getDisplayMedia) { alert('Your browser does not support tab capture. Use a recent Chrome, Edge or Firefox on desktop.'); return; }
    if (!window.isSecureContext) { alert('Tab capture only works on https:// or localhost pages.'); return; }
    const btn = $('#dlPng'), label = btn.textContent;
    let stream;
    try {
      try { stream = await md.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true }); }
      catch (e1) {
        if (e1 && e1.name === 'NotAllowedError') throw e1;
        stream = await md.getDisplayMedia({ video: true, audio: false });
      }
    } catch (e) {
      alert(e && e.name === 'NotAllowedError'
        ? 'Screen capture was cancelled or blocked. Click Download PNG again and choose "Share" for this tab.'
        : 'Could not start tab capture: ' + ((e && e.message) || e));
      return;
    }
    btn.disabled = true; btn.textContent = 'Saving PNG…';
    try {
      const track = stream.getVideoTracks()[0];
      const surface = track && track.getSettings ? track.getSettings().displaySurface : 'browser';
      const video = document.createElement('video');
      video.srcObject = stream; video.muted = true; video.playsInline = true;
      await video.play();
      await new Promise(r => {
        if (video.requestVideoFrameCallback) { video.requestVideoFrameCallback(() => setTimeout(r, 250)); setTimeout(r, 1500); }
        else setTimeout(r, 800);
      });
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) throw new Error('No video frame received.');
      const out = document.createElement('canvas');
      const cx = out.getContext('2d');
      if (surface === 'browser') {
        const rect = $('#map').getBoundingClientRect();
        const sx = vw / window.innerWidth, sy = vh / window.innerHeight;
        out.width = Math.round(rect.width * sx); out.height = Math.round(rect.height * sy);
        cx.drawImage(video, rect.left * sx, rect.top * sy, rect.width * sx, rect.height * sy, 0, 0, out.width, out.height);
      } else {
        out.width = vw; out.height = vh; cx.drawImage(video, 0, 0);
        alert('You shared a window/screen instead of this browser tab, so the whole capture was saved uncropped. Next time pick the "Chrome Tab" / "This tab" option.');
      }
      const blob = await new Promise(res => out.toBlob(res, 'image/png'));
      if (!blob) throw new Error('Could not create the image.');
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = 'heatmap_' + new Date().toISOString().slice(0, 10) + '.png';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      alert('PNG export failed: ' + ((e && e.message) || e));
    } finally {
      stream.getTracks().forEach(t => t.stop());
      btn.disabled = false; btn.textContent = label;
    }
  };

  $('#loadMap').onclick = startMap;
  $('#key').addEventListener('keydown', e => { if (e.key === 'Enter') startMap(); });
  $('#lookupFile').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    setStatus('#lookupStatus', 'Reading…');
    try { state.lookup = buildLookup(firstSheetRows(await readBuffer(f))); lookupReady(); }
    catch (err) { state.lookupOk = false; updateSetupPill(); setStatus('#lookupStatus', err.message, 'err'); }
  };
  $('#dataFile').onchange = e => { const f = e.target.files[0]; if (f) loadData(f); };

  $('#sheetSel').onchange = e => {
    state.active = dsById(+e.target.value); state.activeTouched = true;
    syncDataControls(); showSlicers(); renderInfoUI();
  };
  if ($('#pivotSel')) $('#pivotSel').onchange = e => {
    const v = e.target.value, i = v.indexOf('|');
    if (i < 0) { state.pivotSheet = null; state.pivotCol = null; }
    else { state.pivotSheet = +v.slice(0, i); state.pivotCol = v.slice(i + 1); }
    refreshCard();
  };
  $('#filterSheetSel').onchange = e => {
    state.filterSheetId = +e.target.value;
    showSlicers();
  };
  $('#pinCol').onchange = e => {
    const d = state.active; if (!d) return;
    d.pinManual = true;
    setPinCol(d, e.target.value); analyze(d);
    if (d.slicerEl) { d.slicerEl.remove(); d.slicerEl = null; }
    syncPivotSel(); showSlicers(); renderLayerUI(); renderInfoUI(); refreshData();
  };

  $('#radius').addEventListener('input', e => { $('#oRadius').textContent = (+e.target.value) + ' km'; invalidate(); });
  $('#opacity').addEventListener('input', e => { $('#oOpacity').textContent = e.target.value; invalidate(); });
  $('#basemap').onchange = applyBasemap;
  $('#cardX').onclick = closeCard;
  $('#zoomData').onclick = fitToData;
  $('#pinJumpBtn').onclick = jumpToPincode;
  $('#pinJump').addEventListener('keydown', e => { if (e.key === 'Enter') jumpToPincode(); });

  $('#resetSlicers').onclick = () => {
    const fId = state.filterSheetId || (state.active ? state.active.id : null);
    const d = dsById(fId); if (!d) return;
    analyze(d); buildSlicerUI(d); showSlicers(); renderLayerUI(); renderInfoUI(); refreshData();
  };
  $('#dlUnm').onclick = () => {
    const csv = 'Sheet,Pincode,Rows\n' + (state.unmatched || []).map(([n, p, c]) => '"' + n.replace(/"/g, '""') + '",' + p + ',' + c).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'unmatched_pincodes.csv'; a.click();
  };

  // ---------- Saved session: reopen where you left off ----------
  // The uploaded file is kept in IndexedDB (large, stays in this browser only);
  // settings (filters, layers, map view, tab…) are kept in localStorage.
  const SESSION_KEY = 'pincodeHeatmap.session.v1';
  const session = { ready: false, fileName: null };

  const idb = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      if (!window.indexedDB) return rej(new Error('IndexedDB not available'));
      const r = indexedDB.open('pincode-heatmap', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
    const run = (mode, fn) => open().then(db => new Promise((res, rej) => {
      const t = db.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => res(q && q.result);
      t.onerror = t.onabort = () => rej(t.error);
    }));
    return {
      get: k => run('readonly', s => s.get(k)),
      set: (k, v) => run('readwrite', s => s.put(v, k)),
      del: k => run('readwrite', s => s.delete(k))
    };
  })();

  function readSettings() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { return null; }
  }

  function snapshot() {
    const nameOf = id => { const d = dsById(id); return d ? d.name : null; };
    const prev = readSettings() || {};
    const filters = d => {
      const out = {};
      for (const [col, f] of Object.entries(d.filters)) {
        if (f.type === 'cat') { if (isActive(f)) out[col] = { type: 'cat', off: f.all.filter(v => !f.sel.has(v)) }; }
        else if (f.ranges && f.ranges.some(r => r.a !== '' || r.b !== '')) out[col] = { type: f.type, ranges: f.ranges.map(r => ({ a: r.a, b: r.b })) };
      }
      return out;
    };
    let view = prev.fileName === session.fileName ? prev.view : null;
    if (state.map && state.map.getCenter()) {
      const c = state.map.getCenter();
      view = { lat: c.lat(), lng: c.lng(), zoom: state.map.getZoom() };
    }
    const tabBtn = document.querySelector('.tab-btn.active');
    return {
      v: 1, savedAt: Date.now(), fileName: session.fileName,
      activeName: state.active ? state.active.name : null,
      filterSheetName: nameOf(state.filterSheetId),
      pivot: state.pivotSheet ? { sheet: nameOf(state.pivotSheet), col: state.pivotCol } : null,
      datasets: state.datasets.map(d => ({
        name: d.name, pinCol: d.pinCol, pinManual: !!d.pinManual,
        infoFields: d.infoFields.map(f => ({ col: f.col, agg: f.agg })),
        filters: filters(d)
      })),
      layers: state.layers.map(L => ({
        dsName: nameOf(L.ds), measure: L.measure, agg: L.agg, ramp: L.ramp, shape: L.shape,
        heat: L.heat, dots: L.dots, scale: L.scale, ovl: L.ovl, visible: L.visible
      })),
      layersTouched: state.layersTouched,
      ui: { radius: $('#radius').value, opacity: $('#opacity').value, basemap: $('#basemap').value },
      tab: tabBtn ? tabBtn.dataset.tab : null,
      view, pinnedPin: state.pinnedPin
    };
  }

  function saveSettings() {
    if (!session.ready || !session.fileName || !state.datasets.length) return;
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(snapshot())); }
    catch (e) { console.warn('Could not save session settings:', e); }
  }
  const saveSettingsSoon = debounce(saveSettings, 400);

  function applyRestoreView() {
    const v = state.restoreView;
    if (!state.map || !v || !isFinite(v.lat) || !isFinite(v.lng)) return;
    state.restoreView = null;
    state.map.setCenter({ lat: v.lat, lng: v.lng });
    if (isFinite(v.zoom)) state.map.setZoom(v.zoom);
  }

  function applySettings(s) {
    const byName = n => state.datasets.find(d => d.name === n) || null;
    (s.datasets || []).forEach(sd => {
      const d = byName(sd.name); if (!d) return;
      if (sd.pinCol && d.cols.includes(sd.pinCol) && sd.pinCol !== d.pinCol) { setPinCol(d, sd.pinCol); analyze(d); }
      d.pinManual = !!sd.pinManual;
      for (const [col, sf] of Object.entries(sd.filters || {})) {
        const f = d.filters[col];
        if (!f || f.type !== sf.type) continue;
        if (f.type === 'cat') (sf.off || []).forEach(v => f.sel.delete(v));
        else if (Array.isArray(sf.ranges) && sf.ranges.length) {
          f.ranges = sf.ranges.map(r => ({ a: String(r.a == null ? '' : r.a), b: String(r.b == null ? '' : r.b) }));
          compileConds(f);
        }
      }
      if (d.slicerEl) { d.slicerEl.remove(); d.slicerEl = null; }
      d.infoFields = (sd.infoFields || []).filter(f => d.colType[f.col]).map(f => ({ col: f.col, agg: f.agg }));
    });

    const act = byName(s.activeName);
    if (act) { state.active = act; state.activeTouched = true; }
    const fs = byName(s.filterSheetName);
    if (fs) state.filterSheetId = fs.id;
    state.pivotSheet = null; state.pivotCol = null;
    if (s.pivot) {
      const pd = byName(s.pivot.sheet);
      if (pd && pd.cols.includes(s.pivot.col)) { state.pivotSheet = pd.id; state.pivotCol = s.pivot.col; }
    }

    if (Array.isArray(s.layers) && s.layers.length) {
      const pick = (v, ok, dflt) => ok ? v : dflt;
      state.layers = s.layers.map(l => {
        const d = byName(l.dsName) || state.datasets[0];
        return newLayer({
          ds: d.id,
          measure: (l.measure === '__count' || d.cols.includes(l.measure)) ? l.measure : '__count',
          agg: pick(l.agg, ['sum', 'avg', 'max'].includes(l.agg), 'sum'),
          ramp: pick(l.ramp, !!RAMPS[l.ramp], 'warm'),
          shape: pick(l.shape, SHAPES.includes(l.shape), 'circle'),
          heat: l.heat !== false,
          dots: pick(l.dots, ['ring', 'fill', 'off'].includes(l.dots), 'ring'),
          scale: pick(l.scale, ['linear', 'sqrt', 'log'].includes(l.scale), 'linear'),
          ovl: pick(l.ovl, ['max', 'sum'].includes(l.ovl), 'max'),
          visible: l.visible !== false
        });
      });
      state.layersTouched = !!s.layersTouched;
    }

    const ui = s.ui || {};
    if (ui.radius != null) { $('#radius').value = ui.radius; $('#oRadius').textContent = (+$('#radius').value) + ' km'; }
    if (ui.opacity != null) { $('#opacity').value = ui.opacity; $('#oOpacity').textContent = $('#opacity').value; }
    if (ui.basemap && [...$('#basemap').options].some(o => o.value === ui.basemap)) { $('#basemap').value = ui.basemap; applyBasemap(); }
    if (s.tab) { const b = document.querySelector('.tab-btn[data-tab="' + s.tab + '"]'); if (b) b.click(); }

    if (s.view) { state.needFit = false; state.restoreView = s.view; applyRestoreView(); }
    state.pinnedPin = s.pinnedPin || null;

    syncDataControls(); showSlicers(); renderLayerUI(); renderInfoUI(); refreshData();
  }

  async function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    try { await idb.del('file'); } catch (e) {}
  }

  // Any change in the page (inputs, selects, buttons, map clicks) schedules a save.
  ['input', 'change', 'click'].forEach(ev => document.addEventListener(ev, saveSettingsSoon, true));
  window.addEventListener('pagehide', saveSettings);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveSettings(); });

  $('#clearSession').onclick = async () => {
    if (!confirm('Forget the saved file and all settings, and start fresh?')) return;
    session.ready = false;
    await clearSession();
    location.reload();
  };

  async function restoreSession() {
    let saved = null;
    try { saved = await idb.get('file'); } catch (e) { console.warn('Saved session unavailable:', e); }
    const s = readSettings();
    let loaded = false;
    if (saved && saved.buf) {
      try {
        ingestSheets(sheetsFromBuffer(saved.buf));
        session.fileName = saved.name;
        loaded = true;
      } catch (e) { console.warn('Could not restore saved file:', e); }
    } else if (CFG.DATA_FILE) {
      try { ingestSheets(sheetsFromBuffer(await fetchBuffer(CFG.DATA_FILE))); session.fileName = CFG.DATA_FILE; loaded = true; }
      catch (e) { setStatus('#dataStatus', 'Could not auto-load ' + CFG.DATA_FILE, 'err'); }
    }
    if (loaded && s && s.fileName === session.fileName) {
      try { applySettings(s); } catch (e) { console.warn('Could not apply saved settings:', e); }
    }
    if (loaded && saved && saved.buf) {
      const when = saved.savedAt ? new Date(saved.savedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
      setStatus('#dataStatus', 'Restored ' + saved.name + ' from your last session' + (when ? ' (uploaded ' + when + ')' : '') + '.', 'ok');
    }
    $('#clearSession').style.display = (saved && saved.buf) ? '' : 'none';
    session.ready = true;
  }

  async function boot() {
    const key = CFG.GOOGLE_MAPS_API_KEY;
    if (key && !/PASTE|YOUR/i.test(key)) { $('#key').value = key; startMap(); }
    else { setStatus('#mapStatus', 'No API key found in config.js.', 'err'); $('#setupDrawer').classList.add('open'); }

    if (CFG.PINCODE_FILE) {
      try { state.lookup = buildLookup(firstSheetRows(await fetchBuffer(CFG.PINCODE_FILE))); lookupReady(); }
      catch (e) {
        setStatus('#lookupStatus', 'Could not load ' + CFG.PINCODE_FILE + '.', 'err');
        $('#setupDrawer').classList.add('open');
      }
    } else {
      setStatus('#lookupStatus', 'No PINCODE_FILE configured.', 'err');
      $('#setupDrawer').classList.add('open');
    }

    await restoreSession();
  }
  boot();
})();
