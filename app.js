(() => {
  const $ = (id) => document.getElementById(id);

  const state = {
    cdn: '',
    project: '',
    day: '',
    frames: [], // {t, file, off?}
    segments: [], // {s,e,file}
    daysDoc: null,
    range: null, // {minS, maxE, span}
    currentSeg: null,
    currentAtMs: null,
    meta: new Map(), // file -> { status: 'ok'|'error', duration: number }
    chunks: new Map(), // file -> { duration }
    interp: 8, // default interpolated points between start/end for sparse segments
  };

  const FALLBACK_DURATION_SEC = 60; // fallback duration if metadata fails

  function qs(name) {
    const u = new URL(location.href);
    return u.searchParams.get(name);
  }

  function setStatus(msg) { $("status").textContent = msg || ''; }

  function toISO(ms) { return new Date(ms).toISOString(); }

  function buildSegments(rows) {
    const by = new Map();
    for (const r of rows) {
      const ms = Date.parse(r.t);
      let rec = by.get(r.file);
      if (!rec) rec = { s: ms, e: ms };
      if (ms < rec.s) rec.s = ms;
      if (ms > rec.e) rec.e = ms;
      by.set(r.file, rec);
    }
    return [...by.entries()].map(([file, { s, e }]) => ({ s, e, file })).sort((a, b) => a.s - b.s);
  }

  function pickSegment(segs, atMs) {
    let lo = 0, hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const g = segs[mid];
      if (atMs < g.s) hi = mid - 1;
      else if (atMs > g.e) lo = mid + 1;
      else return g;
    }
    return null;
  }

  function framesForFile(file) {
    return state.frames.filter(r => r.file === file);
  }

  function nearestFrameIndex(list, atMs) {
    const n = list.length;
    if (!n) return 0;
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const t = Date.parse(list[mid].t);
      if (atMs < t) hi = mid - 1;
      else if (atMs > t) lo = mid + 1;
      else return Math.max(0, mid - 1);
    }
    const i1 = Math.max(0, Math.min(n - 1, hi));
    const i2 = Math.max(0, Math.min(n - 1, lo));
    const d1 = Math.abs(atMs - Date.parse(list[i1].t));
    const d2 = Math.abs(atMs - Date.parse(list[i2].t));
    const nearest = d1 <= d2 ? i1 : i2;
    return Math.max(0, nearest - 1);
  }

  // Duration-dependent seeking is handled within navigateTo after loadedmetadata.

  function formatDuration(sec) {
    if (!isFinite(sec) || sec <= 0) return 'unknown';
    const s = Math.floor(sec % 60);
    const m = Math.floor((sec / 60) % 60);
    const h = Math.floor(sec / 3600);
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    if (h > 0) return `${h}:${pad(m)}:${pad(s)}`;
    return `${m}:${pad(s)}`;
  }

  // Removed proactive metadata prefetch to avoid fetching all videos on load.
  // Duration is learned lazily from the main player when a segment is actually played.

  async function fetchJSON(url) {
    const r = await fetch(url, { mode: 'cors' });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.json();
  }

  async function fetchText(url) {
    const r = await fetch(url, { mode: 'cors' });
    if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    return r.text();
  }

  async function loadDays() {
    const cdn = state.cdn.trim();
    const project = state.project.trim();
    if (!cdn || !project) { setStatus('Please set CDN & Project ID.'); return; }
    setStatus('Loading days.json ...');
    const url = `https://${cdn}/${project}/manifest/days.json`;
    try {
      const data = await fetchJSON(url);
      state.daysDoc = data;
      $("daysDump").textContent = JSON.stringify(data, null, 2);
      const days = (data.days || []).map(d => d.day).sort();
      const sel = $("daySelect"); sel.innerHTML = '';
      for (const d of days) {
        const opt = document.createElement('option'); opt.value = d; opt.textContent = d; sel.appendChild(opt);
      }
      if (days.length > 0) { sel.value = days[days.length - 1]; state.day = sel.value; }
      setStatus(`Loaded ${days.length} days. Selected ${state.day || '(none)'}`);
    } catch (e) {
      console.error(e); setStatus('Failed to load days.json');
    }
  }

  async function loadFrames() {
    const { cdn, project } = state;
    const day = state.day || $("daySelect").value;
    if (!cdn || !project || !day) { setStatus('Missing CDN/Project/Day'); return; }
    const url = `https://${cdn}/${project}/data/frames-${day}.jsonl`;
    setStatus(`Loading frames for ${day} ...`);
    try {
      const txt = await fetchText(url);
      const rows = [];
      for (const line of txt.split(/\n+/)) {
        const s = line.trim();
        if (!s) continue;
        try { rows.push(JSON.parse(s)); } catch {}
      }
      // Expand sparse segments: if a file has exactly 2 frames (typically synthetic start/end),
      // insert 8 evenly spaced interior points to improve seeking accuracy.
      const augmented = augmentSparseFrames(rows);
      // Ensure frames are globally ordered by time ascending
      augmented.sort((a, b) => {
        const ta = Date.parse(a.t);
        const tb = Date.parse(b.t);
        if (isNaN(ta) && isNaN(tb)) return 0;
        if (isNaN(ta)) return -1;
        if (isNaN(tb)) return 1;
        return ta - tb;
      });
      state.frames = augmented;
      state.segments = buildSegments(augmented);
      // Try to load duration manifest from server (optional)
      try {
        const manifestUrl = `https://${cdn}/${project}/manifest/video-chunks.json`;
        const doc = await fetchJSON(manifestUrl);
        const m = new Map();
        if (doc && doc.chunks) {
          // Back-compat: nested {chunks:{filename:{duration}}}
          for (const [k, v] of Object.entries(doc.chunks)) {
            if (v && typeof v.duration === 'number' && isFinite(v.duration) && v.duration > 0) m.set(k, { duration: v.duration });
          }
        } else if (doc && typeof doc === 'object') {
          // New flat format: {filename:{duration}}
          for (const [k, v] of Object.entries(doc)) {
            if (v && typeof v.duration === 'number' && isFinite(v.duration) && v.duration > 0) m.set(k, { duration: v.duration });
          }
        }
        state.chunks = m;
      } catch {}
      if (state.segments.length > 0) {
        const minS = state.segments[0].s;
        const maxE = state.segments[state.segments.length - 1].e;
        state.range = { minS, maxE, span: Math.max(1, maxE - minS) };
      } else {
        state.range = null;
      }
      renderTimeline();
      renderTestPoints();
      setStatus(`Frames loaded: rows=${rows.length}, segments=${state.segments.length}`);
    } catch (e) {
      console.error(e); setStatus('Failed to load frames jsonl');
    }
  }

  function knownDuration(file) {
    // prefer metadata from video element
    const m = state.meta.get(file);
    if (m && m.status === 'ok' && isFinite(m.duration) && m.duration > 0) return m.duration;
    // fallback to server manifest
    const c = state.chunks.get(file);
    if (c && isFinite(c.duration) && c.duration > 0) return c.duration;
    return NaN;
  }

  function augmentSparseFrames(rows) {
    const byFile = new Map();
    for (const r of rows) {
      const k = r.file;
      if (!k) continue;
      if (!byFile.has(k)) byFile.set(k, []);
      byFile.get(k).push(r);
    }
    const out = [...rows];
    for (const [file, list] of byFile.entries()) {
      if (list.length !== 2) continue;
      const a = list[0];
      const b = list[1];
      const ta = Date.parse(a.t);
      const tb = Date.parse(b.t);
      if (!isFinite(ta) || !isFinite(tb) || tb <= ta) continue;
      // Only interpolate if both look synthetic or have no offset
      const aSynth = !!a.synthetic || (typeof a.off === 'undefined');
      const bSynth = !!b.synthetic || (typeof b.off === 'undefined');
      if (!(aSynth && bSynth)) continue;
      const steps = Math.max(0, state.interp|0);
      if (steps === 0) continue;
      const dt = (tb - ta) / (steps + 1);
      for (let i = 1; i <= steps; i++) {
        const tms = Math.round(ta + dt * i);
        const tiso = new Date(tms).toISOString();
        out.push({ t: tiso, file, synthetic: true, reason: 'interpolated' });
      }
    }
    return out;
  }

  function renderTimeline() {
    const wrap = $("timeline");
    wrap.innerHTML = '';
    const cursor = document.createElement('div');
    cursor.id = 'cursor'; cursor.className = 'cursor';
    wrap.appendChild(cursor);
    // ensure tooltip exists per render
    const tip = document.createElement('div');
    tip.id = 'tooltip'; tip.className = 'tooltip'; tip.style.display = 'none';
    wrap.appendChild(tip);
    if (state.segments.length === 0 || !state.range) return;
    const { minS, span } = state.range;
    state.segments.forEach((g, idx) => {
      const div = document.createElement('div');
      const isActive = !!(state.currentSeg && state.currentAtMs != null && g.file === state.currentSeg.file && state.currentAtMs >= g.s && state.currentAtMs <= g.e);
      div.className = `seg ${idx % 2 ? 'alt' : ''} ${isActive ? 'active' : ''}`;
      const left = ((g.s - minS) / span) * 100;
      const width = ((g.e - g.s) / span) * 100;
      div.style.left = `${left}%`;
      div.style.width = `${Math.max(width, 0.3)}%`;
      const d = knownDuration(g.file);
      const durLabel = (isFinite(d) && d > 0) ? formatDuration(d) : 'unknown (load on play)';
      // custom tooltip handlers (immediate feedback)
      div.addEventListener('mouseenter', (ev) => showTip(ev, g, durLabel));
      div.addEventListener('mousemove', (ev) => showTip(ev, g, durLabel));
      div.addEventListener('mouseleave', hideTip);
      if (isActive) {
        const tip = document.createElement('div');
        tip.className = 'seg-tip';
        div.appendChild(tip);
      }
      div.addEventListener('click', (ev) => {
        ev.stopPropagation();
        navigateTo(g.s);
      });
      wrap.appendChild(div);
    });
    wrap.onclick = (ev) => {
      const rect = wrap.getBoundingClientRect();
      const frac = (ev.clientX - rect.left) / rect.width;
      const at = Math.round(minS + frac * span);
      navigateTo(at);
    };
    wrap.addEventListener('mouseleave', hideTip);
    updateCursor();
  }

  function showTip(ev, seg, durLabel) {
    const tip = $("tooltip");
    if (!tip) return;
    tip.style.display = 'block';
    tip.textContent = `${seg.file}  ${toISO(seg.s)} → ${toISO(seg.e)}  (${durLabel})`;
    const track = $("timeline");
    const rect = track.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    tip.style.left = `${x}px`;
  }
  function hideTip() {
    const tip = $("tooltip");
    if (!tip) return;
    tip.style.display = 'none';
  }

  function renderTestPoints() {
    const box = $("testPoints"); box.innerHTML = '';
    const limit = Math.min(8, state.segments.length);
    for (let i = 0; i < limit; i++) {
      const g = state.segments[i];
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = toISO(g.s);
      c.title = `${g.file}`;
      c.onclick = () => navigateTo(g.s);
      box.appendChild(c);
    }
  }

  function videoUrl(file) {
    return `https://${state.cdn}/${state.project}/data/${file}`;
  }

  function navigateTo(atMs) {
    $("currentTime").textContent = `Target: ${toISO(atMs)}`;
    const seg = pickSegment(state.segments, atMs);
    if (!seg) { alert('No coverage at this time'); setStatus('No coverage at this time'); return; }
    const url = videoUrl(seg.file);
    const v = $("player");
    const autoPlay = !v.src || v.src !== url;
    // Compute ratio using frames; apply after metadata is available
    const list = framesForFile(seg.file);
    const idx = nearestFrameIndex(list, atMs);
    const ratio = Math.max(0, Math.min(1, list.length ? (idx / list.length) : 0));
    // Prepare handlers
    const onLoadedMeta = () => {
      try {
        const dur = (typeof v.duration === 'number' && isFinite(v.duration) && v.duration > 0) ? v.duration : FALLBACK_DURATION_SEC;
        state.meta.set(seg.file, { status: (dur === FALLBACK_DURATION_SEC ? 'error' : 'ok'), duration: dur });
        v.currentTime = ratio * dur;
        renderTimeline();
        updateCursor();
      } catch {}
      if (autoPlay) { v.play().catch(()=>{}); }
    };
    const onError = () => {
      try {
        state.meta.set(seg.file, { status: 'error', duration: NaN });
        const d = knownDuration(seg.file);
        const dur = (isFinite(d) && d > 0) ? d : FALLBACK_DURATION_SEC;
        v.currentTime = ratio * dur;
      } catch {}
      if (autoPlay) { v.play().catch(()=>{}); }
    };
    // If same file, seek immediately using known or current duration
    if (v.src === url) {
      const known = state.meta.get(seg.file);
      let kd = knownDuration(seg.file);
      let dur = (known && known.status === 'ok' && isFinite(known.duration) && known.duration > 0) ? known.duration : (isFinite(v.duration) && v.duration > 0 ? v.duration : kd);
      if (isFinite(dur) && dur > 0) {
        // Cache if not cached
        if (!known || known.status !== 'ok') state.meta.set(seg.file, { status: 'ok', duration: dur });
        try { v.currentTime = ratio * dur; } catch {}
        renderTimeline();
        updateCursor();
        setStatus(`Playing ${seg.file}`);
        state.currentSeg = seg;
        state.currentAtMs = atMs;
        updateCursor();
        return;
      }
    }
    // Attach listeners via handler assignment to replace any prior handlers
    v.onloadedmetadata = onLoadedMeta;
    v.onerror = onError;
    // Set crossorigin to allow metadata without full download on CORS-enabled CDN
    try { v.crossOrigin = 'anonymous'; } catch {}
    v.src = url;
    setStatus(`Playing ${seg.file}`);
    state.currentSeg = seg;
    state.currentAtMs = atMs;
    updateCursor();
  }

  function updateCursor() {
    const cur = $("cursor");
    // console.log('updateCursor: ', cur, state.range);
    if (!cur || !state.range) return;
    const at = state.currentAtMs != null ? state.currentAtMs : state.range.minS;
    // console.log('at: ', at);
    const { minS, span } = state.range;
    const leftPct = ((at - minS) / span) * 100;
    cur.style.left = `${Math.max(0, Math.min(100, leftPct))}%`;
  }

  function initFromURL() {
    const cdn = qs('cdn') || 'd340disq61lpxl.cloudfront.net';
    const project = qs('project-id') || '';
    state.cdn = cdn; state.project = project;
    $("cdn").value = cdn; $("project").value = project;
    const interp = parseInt(qs('interp') || '');
    if (!Number.isNaN(interp) && interp >= 0 && interp <= 100) { state.interp = interp; }
  }

  function wire() {
    $("loadDays").onclick = async () => { state.cdn = $("cdn").value; state.project = $("project").value; await loadDays(); };
    $("daySelect").onchange = (e) => { state.day = e.target.value; };
    $("loadFrames").onclick = async () => { await loadFrames(); };
    $("jumpBtn").onclick = () => {
      const s = $("isoInput").value.trim();
      if (!s) return;
      const ms = Date.parse(s);
      if (isNaN(ms)) { setStatus('Invalid ISO time'); return; }
      navigateTo(ms);
    };
  }

  window.addEventListener('DOMContentLoaded', async () => {
    initFromURL();
    wire();
    const v = $("player");
    v.addEventListener('timeupdate', () => {
      if (state.currentSeg && state.range) {
        const list = state.frames.filter(r => r.file === state.currentSeg.file);
        if (list.length > 0) {
          const meta = state.meta.get(state.currentSeg.file);
          const dur = (meta && meta.status === 'ok' && isFinite(meta.duration) && meta.duration > 0) ? meta.duration : FALLBACK_DURATION_SEC;
          const idx = Math.max(0, Math.min(list.length - 1, Math.round((v.currentTime / dur) * list.length)));
          const tStr = list[idx].t;
          const at = Date.parse(tStr);
          if (!Number.isNaN(at)) {
            state.currentAtMs = at;
            $("currentTime").textContent = `Now: ${tStr}`;
            updateCursor();
          }
        }
      }
    });
    if (state.cdn && state.project) {
      await loadDays();
      if (state.day) await loadFrames();
    }
  });
})();
