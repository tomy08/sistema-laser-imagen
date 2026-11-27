/* =========================================================
   Laser Spot Camera — JavaScript puro
   ---------------------------------------------------------
   Detección por fotograma:
   1. Se dibuja el video reducido (~400 px) en un canvas oculto.
   2. Se clasifica cada píxel: rojo intenso / núcleo saturado.
   3. Se descartan los píxeles que no cambiaron respecto a un
      modelo de fondo (objetos rojos que ya estaban en la escena).
   4. Se agrupan píxeles vecinos y se elige el mejor grupo.
   5. Se refina la posición en resolución completa (sub-píxel).
   6. Se suaviza con un filtro "One Euro" y se dibuja.

   Puntos guardados:
   - Si el láser queda quieto (dentro de un radio pequeño) durante
     el tiempo configurado, se guarda un punto.
   - Los puntos se guardan normalizados (0..1) respecto del video,
     así siguen alineados aunque cambie el tamaño de la pantalla.
   - Se pueden editar (agregar / mover / borrar) y exportar como
     imagen PNG con todos los puntos dibujados.
   ========================================================= */
'use strict';

(() => {
  // ---------- Referencias al DOM ----------
  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const overlay = $('overlay');
  const octx = overlay.getContext('2d');
  const statusEl = $('status');
  const statusText = $('statusText');
  const toastEl = $('toast');
  const startScreen = $('startScreen');
  const startBtn = $('startBtn');
  const startError = $('startError');
  const mainBar = $('mainBar');
  const settingsEl = $('settings');
  const editBar = $('editBar');
  const toggleDetectBtn = $('toggleDetect');
  const openPointsBtn = $('openPoints');
  const countEl = $('count');
  const exportBtn = $('exportBtn');
  const exportBtn2 = $('exportBtn2');
  const toggleSettingsBtn = $('toggleSettings');
  const switchCamBtn = $('switchCam');
  const deletePointBtn = $('deletePoint');
  const clearPointsBtn = $('clearPoints');
  const doneEditBtn = $('doneEdit');
  const sensInput = $('sensitivity');
  const dwellInput = $('dwell');
  const sizeInput = $('circleSize');
  const sensVal = $('sensitivityVal');
  const dwellVal = $('dwellVal');
  const sizeVal = $('circleSizeVal');
  const retakePhotoBtn = $('retakePhoto');
  const projectChip = $('projectChip');
  const projectNameEl = $('projectName');
  const projectsSheet = $('projectsSheet');
  const closeProjectsBtn = $('closeProjects');
  const newProjectBtn = $('newProject');
  const projectList = $('projectList');

  // ---------- Constantes ----------
  const PROC_LONG_SIDE = 400;      // lado mayor del análisis rápido (px)
  const LOST_FRAMES_TO_HIDE = 4;   // fotogramas sin láser antes de ocultar el círculo
  const BG_ALPHA = 0.04;           // velocidad de adaptación del modelo de fondo
  const JUMP_FRACTION = 0.12;      // salto mayor a esto (fracción del video) => sin suavizado
  const DWELL_RADIUS = 0.012;      // radio "quieto" (fracción del lado mayor del video)
  const DUPLICATE_RADIUS = 0.02;   // no guardar dos puntos más cerca que esto
  const SMOOTHING = 0.45;          // suavizado del marcador (0..1)
  const SETTINGS_KEY = 'laserSpotSettings.v2';
  const OLD_POINTS_KEY = 'laserSpotPoints.v1'; // versión anterior (una sola lista)
  const ACTIVE_KEY = 'laserSpotActiveProject';

  // ---------- Ajustes (persisten en el navegador) ----------
  const settings = { sensitivity: 55, dwellSec: 1.5, circleSize: 16 };
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (saved && typeof saved === 'object') Object.assign(settings, saved);
  } catch (_) { /* almacenamiento no disponible */ }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (_) {}
  }

  // ---------- Base de datos local (IndexedDB) ----------
  // Cada "imagen" (proyecto) = { id, name, points: [{x,y}], photo: Blob|null,
  //                              thumb: dataURL|null, created, updated }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const DB = {
    db: null,
    async open() {
      if (typeof indexedDB === 'undefined') return;
      try {
        const r = indexedDB.open('laserSpot', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('projects', { keyPath: 'id' });
        this.db = await reqP(r);
      } catch (_) { this.db = null; }
    },
    store(mode) { return this.db.transaction('projects', mode).objectStore('projects'); },
    async all() { return this.db ? reqP(this.store('readonly').getAll()) : []; },
    async put(p) { if (this.db) await reqP(this.store('readwrite').put(p)); },
    async del(id) { if (this.db) await reqP(this.store('readwrite').delete(id)); },
  };

  // ---------- Imágenes (proyectos) y sus puntos ----------
  let projects = [];
  let active = null;   // imagen en uso
  let points = [];     // = active.points (mismo arreglo)

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function makeProject(name, pts = []) {
    const now = Date.now();
    return { id: newId(), name, points: pts, photo: null, thumb: null, created: now, updated: now };
  }

  function persist(p) {
    p.updated = Date.now();
    DB.put(p).catch(() => toast('No se pudo guardar en el celular', true));
  }

  function savePoints() {
    countEl.textContent = points.length;
    if (active) persist(active);
  }

  function nextDefaultName() {
    let n = projects.length + 1;
    while (projects.some((p) => p.name === `Imagen ${n}`)) n++;
    return `Imagen ${n}`;
  }

  // ---------- Utilidades ----------
  const lerp = (a, b, t) => a + (b - a) * t;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  /** Umbrales derivados de la sensibilidad (0 = estricto, 100 = sensible). */
  function thresholds() {
    const t = settings.sensitivity / 100;
    return {
      rMin: lerp(245, 130, t),            // intensidad mínima del canal rojo
      diff: lerp(110, 35, t),             // rojo - max(verde, azul)
      bgDiff: lerp(80, 22, t),            // cuánto debe superar al fondo
      contrast: lerp(60, 18, t),          // brillo del punto vs. su entorno
      maxAreaFrac: lerp(0.002, 0.012, t), // tamaño máximo del grupo
    };
  }

  let toastTimer = 0;
  function toast(text, neutral = false) {
    toastEl.textContent = text;
    toastEl.classList.toggle('neutral', neutral);
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1800);
  }

  // ---------- Filtro One Euro (suavizado adaptativo) ----------
  class LowPass {
    constructor() { this.y = null; }
    filter(x, a) { this.y = this.y === null ? x : a * x + (1 - a) * this.y; return this.y; }
    reset() { this.y = null; }
  }

  class OneEuro {
    constructor(minCutoff, beta, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.x = new LowPass();
      this.dx = new LowPass();
      this.tPrev = null;
    }
    static alpha(cutoff, dt) {
      const tau = 1 / (2 * Math.PI * cutoff);
      return 1 / (1 + tau / dt);
    }
    filter(value, tMs) {
      if (this.tPrev === null || this.x.y === null) {
        this.tPrev = tMs;
        this.dx.y = 0;
        return this.x.filter(value, 1);
      }
      const dt = Math.max(1e-3, (tMs - this.tPrev) / 1000);
      this.tPrev = tMs;
      const dValue = (value - this.x.y) / dt;
      const edx = this.dx.filter(dValue, OneEuro.alpha(this.dCutoff, dt));
      const cutoff = this.minCutoff + this.beta * Math.abs(edx);
      return this.x.filter(value, OneEuro.alpha(cutoff, dt));
    }
    reset() { this.x.reset(); this.dx.reset(); this.tPrev = null; }
  }

  const filterX = new OneEuro(lerp(12, 0.4, SMOOTHING), lerp(0.05, 0.004, SMOOTHING));
  const filterY = new OneEuro(lerp(12, 0.4, SMOOTHING), lerp(0.05, 0.004, SMOOTHING));

  // ---------- Canvas de trabajo (ocultos) ----------
  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { willReadFrequently: true });
  const fine = document.createElement('canvas');
  const fctx = fine.getContext('2d', { willReadFrequently: true });
  // Última foto de la escena SIN láser (se usa para editar y exportar)
  const photo = document.createElement('canvas');
  const pctx = photo.getContext('2d');
  let photoReady = false;
  let photoTime = 0;
  // Foto guardada de la imagen activa (fondo del editor y de la exportación)
  const projPhoto = document.createElement('canvas');
  const ppctx = projPhoto.getContext('2d');
  let projPhotoReady = false;
  let photoLoadToken = 0;

  let pw = 0, ph = 0;          // tamaño del análisis rápido
  let sx = 1, sy = 1;          // factor proc -> píxeles reales del video
  let mask = null, score = null, visited = null, queue = null;
  let bgR = null, bgRed = null, bgLum = null, bgReady = false;
  let fineScore = new Float32Array(200 * 200);

  // ---------- Estado ----------
  const state = {
    stream: null,
    track: null,
    facing: 'environment',
    mirrored: false,
    started: false,
    detecting: true,
    switching: false,
    found: false,
    lostFrames: 999,
    raw: null,        // posición sin suavizar (px del video)
    smooth: null,     // posición suavizada (px del video)
    blobR: 4,         // radio del punto (px del video)
    alpha: 0,         // opacidad del marcador
    dwell: null,      // seguimiento del láser quieto
    highlight: null,  // { idx, until } punto recién guardado
    newFrame: true,
    hasVFC: 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
    vfcStarted: false,
    wakeLock: null,
    dpr: 1,
  };

  // Editor de puntos
  const edit = { active: false, selected: -1, drag: null };

  function ensureBuffers(vw, vh) {
    const s = PROC_LONG_SIDE / Math.max(vw, vh);
    const w = Math.max(16, Math.round(vw * s));
    const h = Math.max(16, Math.round(vh * s));
    sx = vw / w;
    sy = vh / h;
    if (w === pw && h === ph) return;
    pw = w; ph = h;
    work.width = pw; work.height = ph;
    const n = pw * ph;
    mask = new Uint8Array(n);
    score = new Float32Array(n);
    visited = new Uint8Array(n);
    queue = new Int32Array(n);
    bgR = new Float32Array(n);
    bgRed = new Float32Array(n);
    bgLum = new Float32Array(n);
    bgReady = false;
  }

  /** Brillo medio del canal rojo en el anillo que rodea al rectángulo. */
  function ringMeanR(data, minX, minY, maxX, maxY, pad) {
    const x0 = minX - pad, x1 = maxX + pad, y0 = minY - pad, y1 = maxY + pad;
    let sum = 0, cnt = 0;
    const add = (x, y) => {
      if (x < 0 || y < 0 || x >= pw || y >= ph) return;
      sum += data[(y * pw + x) * 4];
      cnt++;
    };
    for (let x = x0; x <= x1; x++) { add(x, y0); add(x, y1); }
    for (let y = y0 + 1; y < y1; y++) { add(x0, y); add(x1, y); }
    return cnt ? sum / cnt : null;
  }

  // ---------- Etapa 1: detección rápida en baja resolución ----------
  function detectCoarse(th) {
    wctx.drawImage(video, 0, 0, pw, ph);
    const data = wctx.getImageData(0, 0, pw, ph).data;
    const n = pw * ph;
    const useBg = bgReady;

    // Zona protegida: el fondo no aprende donde está el láser ahora
    let pzx = -1e9, pzy = -1e9, pzr2 = 0;
    if (state.raw && state.lostFrames < 15) {
      pzx = state.raw.x / sx;
      pzy = state.raw.y / sy;
      const rr = state.blobR / sx + 8;
      pzr2 = rr * rr;
    }

    for (let i = 0, p = 0, x = 0, y = 0; i < n; i++, p += 4) {
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const mx = g > b ? g : b;
      const red = r - mx;
      const lum = (r + g + b) / 3;
      let c = 0;
      if (r >= th.rMin && red >= th.diff) c = 1;                 // rojo intenso dominante
      else if (r >= 250 && g >= 200 && b >= 180) c = 2;          // centro saturado (blanco)

      if (c && useBg && (r - bgR[i]) < th.bgDiff && (red - bgRed[i]) < th.bgDiff &&
          (lum - bgLum[i]) < th.bgDiff) {
        // Rojo que ya estaba en la escena: no inicia un grupo, pero puede servir
        // de "halo" a un núcleo brillante nuevo (láser sobre una superficie roja).
        c = c === 1 ? 3 : 0;
      }

      mask[i] = c;
      score[i] = c === 1 || c === 2 ? r + (red > 0 ? red : 0) + (c === 2 ? 60 : 0) : 0;

      if (!bgReady) {
        bgR[i] = r; bgRed[i] = red; bgLum[i] = lum;
      } else {
        const dx = x - pzx, dy = y - pzy;
        if (dx * dx + dy * dy > pzr2) {
          bgR[i] += (r - bgR[i]) * BG_ALPHA;
          bgRed[i] += (red - bgRed[i]) * BG_ALPHA;
          bgLum[i] += (lum - bgLum[i]) * BG_ALPHA;
        }
      }
      if (++x === pw) { x = 0; y++; }
    }
    bgReady = true;

    // ---- Agrupación por componentes conexas (8 vecinos) ----
    visited.fill(0);
    const maxArea = Math.max(30, n * th.maxAreaFrac);
    const prev = state.raw && state.lostFrames < 10 ? { x: state.raw.x / sx, y: state.raw.y / sy } : null;
    let best = null, bestRank = -Infinity;

    for (let i = 0; i < n; i++) {
      if (!mask[i] || mask[i] === 3 || visited[i]) continue;
      let head = 0, tail = 0;
      queue[tail++] = i;
      visited[i] = 1;
      let count = 0, redCount = 0, coreCount = 0, staticHalo = false;
      let sw = 0, sxw = 0, syw = 0, maxS = 0, maxR = 0;
      let minX = pw, maxX = 0, minY = ph, maxY = 0;

      while (head < tail) {
        const j = queue[head++];
        const jx = j % pw, jy = (j - jx) / pw;
        const w = score[j];
        count++;
        if (mask[j] === 1) redCount++; else coreCount++;
        sw += w; sxw += w * (jx + 0.5); syw += w * (jy + 0.5);
        if (w > maxS) maxS = w;
        const rv = data[j * 4];
        if (rv > maxR) maxR = rv;
        if (jx < minX) minX = jx; if (jx > maxX) maxX = jx;
        if (jy < minY) minY = jy; if (jy > maxY) maxY = jy;
        if (tail >= n) continue;
        for (let oy = -1; oy <= 1; oy++) {
          const ny = jy + oy;
          if (ny < 0 || ny >= ph) continue;
          for (let ox = -1; ox <= 1; ox++) {
            if (!ox && !oy) continue;
            const nx = jx + ox;
            if (nx < 0 || nx >= pw) continue;
            const k = ny * pw + nx;
            const mk = mask[k];
            if (mk === 3) { staticHalo = true; continue; } // halo rojo de fondo: no se expande
            if (mk && !visited[k]) { visited[k] = 1; queue[tail++] = k; }
          }
        }
      }

      // ---- Filtros anti falsos positivos ----
      if (count > maxArea) continue;                                 // objeto rojo grande
      if (redCount === 0 && !(staticHalo && count <= 40)) continue;  // luz blanca sin halo rojo
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      const fill = count / (bw * bh);
      const aspect = Math.max(bw, bh) / Math.min(bw, bh);
      if (count >= 10 && (fill < 0.3 || aspect > 3.5)) continue;     // forma no compacta
      const ring = ringMeanR(data, minX, minY, maxX, maxY, 3);
      if (ring !== null && maxR - ring < th.contrast) continue;      // no destaca del entorno

      const cx = sxw / sw, cy = syw / sw;
      let rank = maxS + (sw / count) * 0.5 + (coreCount > 0 ? 60 : 0);
      if (prev) rank -= Math.min(Math.hypot(cx - prev.x, cy - prev.y), 120) * 0.6; // continuidad
      if (rank > bestRank) {
        bestRank = rank;
        best = { x: cx * sx, y: cy * sy, r: Math.sqrt(count / Math.PI) * sx };
      }
    }
    return best;
  }

  // ---------- Etapa 2: refinamiento en resolución completa ----------
  function refine(coarse, vw, vh, th) {
    const half = Math.round(clamp(coarse.r * 2.5 + 10, 12, 90));
    const size = half * 2;
    const x0 = clamp(Math.round(coarse.x) - half, 0, Math.max(0, vw - size));
    const y0 = clamp(Math.round(coarse.y) - half, 0, Math.max(0, vh - size));
    const w = Math.min(size, vw - x0), h = Math.min(size, vh - y0);
    if (w < 4 || h < 4) return null;
    if (fine.width !== w || fine.height !== h) { fine.width = w; fine.height = h; }

    fctx.drawImage(video, x0, y0, w, h, 0, 0, w, h);
    const d = fctx.getImageData(0, 0, w, h).data;
    const n = w * h;
    if (fineScore.length < n) fineScore = new Float32Array(n);

    const rMin = th.rMin * 0.85, diffMin = th.diff * 0.5;
    let maxS = 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = d[p], g = d[p + 1], b = d[p + 2];
      const red = r - (g > b ? g : b);
      const core = r >= 250 && g >= 200 && b >= 180;
      let v = 0;
      if ((r >= rMin && red >= diffMin) || core) v = r + (red > 0 ? red : 0) + (core ? 60 : 0);
      fineScore[i] = v;
      if (v > maxS) maxS = v;
    }
    if (maxS === 0) return null;

    // Centroide ponderado de los píxeles más intensos (precisión sub-píxel)
    const cut = maxS * 0.7;
    const lx = coarse.x - x0, ly = coarse.y - y0;
    const maxD2 = Math.pow(coarse.r * 2 + 6, 2);
    let sw = 0, sxw = 0, syw = 0;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const v = fineScore[i];
        if (v <= cut) continue;
        const dx = x + 0.5 - lx, dy = y + 0.5 - ly;
        if (dx * dx + dy * dy > maxD2) continue;
        const wgt = (v - cut) * (v - cut);
        sw += wgt; sxw += wgt * (x + 0.5); syw += wgt * (y + 0.5);
      }
    }
    if (sw === 0) return null;
    return { x: x0 + sxw / sw, y: y0 + syw / sw };
  }

  // ---------- Detección completa de un fotograma ----------
  function detect(now, vw, vh) {
    const th = thresholds();
    ensureBuffers(vw, vh);
    const coarse = detectCoarse(th);

    if (coarse) {
      const pos = refine(coarse, vw, vh, th) || coarse;
      const jumped = state.raw && Math.hypot(pos.x - state.raw.x, pos.y - state.raw.y) > Math.max(vw, vh) * JUMP_FRACTION;
      if (!state.smooth || state.lostFrames >= LOST_FRAMES_TO_HIDE || jumped) {
        filterX.reset(); filterY.reset();
      }
      state.raw = { x: pos.x, y: pos.y };
      state.smooth = { x: filterX.filter(pos.x, now), y: filterY.filter(pos.y, now) };
      state.blobR = coarse.r;
      state.lostFrames = 0;
      state.found = true;
    } else {
      state.lostFrames++;
      if (state.lostFrames >= LOST_FRAMES_TO_HIDE) state.found = false;
    }
    updateDwell(now, vw, vh);
  }

  // ---------- Guardado automático cuando el láser queda quieto ----------
  function updateDwell(now, vw, vh) {
    if (!state.found || !state.raw) { state.dwell = null; return; }
    if (state.lostFrames > 0) return; // parpadeo breve: no reinicia ni acumula
    const p = state.raw;
    const R = Math.max(vw, vh) * DWELL_RADIUS;
    const d = state.dwell;
    if (!d || Math.hypot(p.x - d.cx, p.y - d.cy) > R) {
      state.dwell = { cx: p.x, cy: p.y, sx: p.x, sy: p.y, n: 1, start: now, done: false };
      return;
    }
    d.sx += p.x; d.sy += p.y; d.n++;
    d.cx = d.sx / d.n; d.cy = d.sy / d.n;
    if (!d.done && now - d.start >= settings.dwellSec * 1000) {
      d.done = true;
      commitPoint(d.cx / vw, d.cy / vh, vw, vh, now);
    }
  }

  function commitPoint(nx, ny, vw, vh, now) {
    const limit = Math.max(vw, vh) * DUPLICATE_RADIUS;
    const dup = points.findIndex((q) => Math.hypot((q.x - nx) * vw, (q.y - ny) * vh) < limit);
    if (dup >= 0) {
      state.highlight = { idx: dup, until: now + 900 };
      toast(`El punto ${dup + 1} ya estaba guardado`, true);
      return;
    }
    points.push({ x: nx, y: ny });
    // La primera vez, la escena actual pasa a ser la foto de esta imagen
    if (!projPhotoReady && (photoReady || capturePhoto())) setProjectPhoto(photo);
    savePoints();
    state.highlight = { idx: points.length - 1, until: now + 900 };
    toast(`Punto ${points.length} guardado`);
    if (navigator.vibrate) navigator.vibrate(60);
  }

  // ---------- Foto limpia de la escena (sin láser) ----------
  function capturePhoto() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw) return false;
    if (photo.width !== vw || photo.height !== vh) { photo.width = vw; photo.height = vh; }
    pctx.drawImage(video, 0, 0, vw, vh);
    photoReady = true;
    return true;
  }

  /** Copia una imagen como foto de la imagen activa y la guarda (JPEG + miniatura). */
  function setProjectPhoto(src) {
    const w = src.width, h = src.height;
    if (!w || !h) return;
    projPhoto.width = w; projPhoto.height = h;
    ppctx.drawImage(src, 0, 0, w, h);
    projPhotoReady = true;
    photoLoadToken++; // descarta cargas pendientes de otra foto

    const proj = active;
    const t = document.createElement('canvas');
    t.width = 160; t.height = Math.max(1, Math.round((160 * h) / w));
    t.getContext('2d').drawImage(src, 0, 0, t.width, t.height);
    try { proj.thumb = t.toDataURL('image/jpeg', 0.7); } catch (_) {}
    projPhoto.toBlob((blob) => {
      if (!blob) return;
      proj.photo = blob;
      persist(proj);
    }, 'image/jpeg', 0.9);
  }

  /** Carga la foto guardada de una imagen en el canvas projPhoto. */
  async function loadProjectPhoto(p) {
    const token = ++photoLoadToken;
    projPhotoReady = false;
    if (!p || !p.photo) return;
    const url = URL.createObjectURL(p.photo);
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
      if (token !== photoLoadToken) return;
      projPhoto.width = img.naturalWidth;
      projPhoto.height = img.naturalHeight;
      ppctx.drawImage(img, 0, 0);
      projPhotoReady = true;
    } catch (_) {
      /* foto dañada: se tomará una nueva */
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** Asegura que la imagen activa tenga foto (si no, usa la escena actual). */
  function ensureProjectPhoto() {
    if (projPhotoReady) return true;
    if (!photoReady && !capturePhoto()) return false;
    setProjectPhoto(photo);
    return true;
  }

  function updatePhoto(now) {
    // Sólo cuando hace rato que no se ve el láser, una vez por segundo
    if (state.detecting && state.lostFrames < 10) return;
    if (photoReady && now - photoTime < 1000) return;
    if (capturePhoto()) photoTime = now;
  }

  // ---------- Alineación imagen <-> pantalla (object-fit: cover) ----------
  function getMapping(iw, ih) {
    const cw = overlay.clientWidth, ch = overlay.clientHeight;
    const scale = Math.max(cw / iw, ch / ih);
    return { iw, ih, scale, ox: (cw - iw * scale) / 2, oy: (ch - ih * scale) / 2, cw, ch };
  }

  function toScreen(px, py, m) {
    let x = m.ox + px * m.scale;
    const y = m.oy + py * m.scale;
    if (state.mirrored) x = m.cw - x;
    return { x, y };
  }

  /** Coordenadas de pantalla -> coordenadas normalizadas (0..1) de la imagen. */
  function toNormalized(x, y, m) {
    if (state.mirrored) x = m.cw - x;
    return { x: (x - m.ox) / m.scale / m.iw, y: (y - m.oy) / m.scale / m.ih };
  }

  function resizeOverlay() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = Math.round(overlay.clientWidth * dpr);
    const h = Math.round(overlay.clientHeight * dpr);
    if (overlay.width !== w || overlay.height !== h || state.dpr !== dpr) {
      overlay.width = w;
      overlay.height = h;
      state.dpr = dpr;
    }
  }

  // ---------- Dibujo ----------
  /** Punto guardado: círculo rojo relleno con borde blanco y número. */
  function drawSavedPoint(ctx, x, y, r, label, selected) {
    ctx.save();
    if (selected) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, r * 0.25);
      ctx.setLineDash([r * 0.6, r * 0.4]);
      ctx.beginPath();
      ctx.arc(x, y, r * 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = r * 0.6;
    ctx.fillStyle = '#ff2a2a';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = Math.max(1.5, r * 0.22);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    const fs = Math.max(11, r * 1.25);
    ctx.font = `700 ${fs}px system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(3, fs * 0.28);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.fillStyle = '#ffffff';
    const tx = x + r * 1.35, ty = y - r * 1.1;
    ctx.strokeText(String(label), tx, ty);
    ctx.fillText(String(label), tx, ty);
    ctx.restore();
  }

  /** Marcador del láser en vivo: aro rojo + progreso de guardado. */
  function drawLiveMarker(x, y, r, a, progress) {
    octx.save();
    octx.globalAlpha = a;
    octx.shadowColor = 'rgba(255, 30, 30, 0.9)';
    octx.shadowBlur = 12;
    octx.lineWidth = Math.max(2, r * 0.18);
    octx.strokeStyle = '#ff2a2a';
    octx.fillStyle = 'rgba(255, 40, 40, 0.22)';
    octx.beginPath();
    octx.arc(x, y, r, 0, Math.PI * 2);
    octx.fill();
    octx.stroke();
    octx.shadowBlur = 0;
    if (progress > 0) {
      octx.strokeStyle = '#ffffff';
      octx.lineWidth = 3;
      octx.lineCap = 'round';
      octx.beginPath();
      octx.arc(x, y, r + 6, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2);
      octx.stroke();
    }
    octx.fillStyle = '#ffffff';
    octx.beginPath();
    octx.arc(x, y, Math.max(1.5, r * 0.12), 0, Math.PI * 2);
    octx.fill();
    octx.restore();
  }

  function savedRadius() { return Math.max(5, settings.circleSize * 0.55); }

  function drawPoints(m, now) {
    const r = savedRadius();
    points.forEach((p, i) => {
      const s = toScreen(p.x * m.iw, p.y * m.ih, m);
      let rr = r;
      if (state.highlight && state.highlight.idx === i && now < state.highlight.until) {
        rr = r * (1 + 0.6 * Math.sin(((state.highlight.until - now) / 900) * Math.PI));
      }
      drawSavedPoint(octx, s.x, s.y, rr, i + 1, edit.active && edit.selected === i);
    });
  }

  function draw(now) {
    resizeOverlay();
    const cw = overlay.clientWidth, ch = overlay.clientHeight;
    octx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    octx.clearRect(0, 0, cw, ch);

    // Modo edición: foto congelada + puntos
    if (edit.active && projPhotoReady) {
      const m = getMapping(projPhoto.width, projPhoto.height);
      octx.save();
      if (state.mirrored) { octx.translate(cw, 0); octx.scale(-1, 1); }
      octx.drawImage(projPhoto, m.ox, m.oy, m.iw * m.scale, m.ih * m.scale);
      octx.restore();
      drawPoints(m, now);
      return;
    }

    if (!video.videoWidth) return;
    const m = getMapping(video.videoWidth, video.videoHeight);
    drawPoints(m, now);

    const target = state.found && state.detecting ? 1 : 0;
    state.alpha += (target - state.alpha) * (target ? 0.7 : 0.4);
    if (state.alpha < 0.02) state.alpha = 0;

    if (state.alpha > 0 && state.smooth) {
      const p = toScreen(state.smooth.x, state.smooth.y, m);
      let progress = 0;
      const d = state.dwell;
      if (d && !d.done) {
        const elapsed = now - d.start;
        if (elapsed > 150) progress = clamp(elapsed / (settings.dwellSec * 1000), 0, 1);
      }
      drawLiveMarker(p.x, p.y, settings.circleSize, state.alpha, progress);
    }
  }

  // ---------- Estado visual ----------
  let lastStatus = '';
  function updateStatus() {
    let cls, text;
    if (edit.active) { cls = 'paused'; text = 'Editando puntos'; }
    else if (!state.detecting) { cls = 'paused'; text = 'Detección pausada'; }
    else if (state.found) {
      const d = state.dwell;
      cls = 'found';
      text = d && !d.done ? 'Láser detectado · mantenelo quieto' : 'Láser detectado';
    } else { cls = 'searching'; text = 'Buscando láser'; }
    const key = cls + text;
    if (key !== lastStatus) {
      lastStatus = key;
      statusEl.className = 'status ' + cls;
      statusText.textContent = text;
    }
  }

  // ---------- Bucle principal (requestAnimationFrame) ----------
  function loop(now) {
    requestAnimationFrame(loop);
    const vw = video.videoWidth, vh = video.videoHeight;

    if (!edit.active && vw && video.readyState >= 2 && !state.switching) {
      if (state.detecting && (!state.hasVFC || state.newFrame)) {
        // Con requestVideoFrameCallback sólo se analiza cuando hay un fotograma nuevo
        state.newFrame = false;
        detect(now, vw, vh);
      }
      updatePhoto(now);
    }

    updateStatus();
    draw(now);
  }

  function startFrameCallbacks() {
    if (!state.hasVFC || state.vfcStarted) return;
    state.vfcStarted = true;
    const onFrame = () => {
      state.newFrame = true;
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }

  // ---------- Cámara ----------
  function stopCamera() {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
    state.track = null;
  }

  async function startCamera() {
    if (!window.isSecureContext) {
      throw new Error('La cámara sólo funciona en HTTPS (o en localhost). Abrí la app desde una dirección https://');
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Este navegador no permite acceder a la cámara.');
    }

    stopCamera();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: state.facing },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 60, max: 60 },
        },
      });
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) throw err;
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: state.facing } });
    }

    state.stream = stream;
    state.track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    await video.play();

    const s = state.track.getSettings ? state.track.getSettings() : {};
    state.mirrored = s.facingMode ? s.facingMode === 'user' : state.facing === 'user';
    video.classList.toggle('mirrored', state.mirrored);

    // Reiniciar seguimiento, fondo y foto
    bgReady = false;
    photoReady = false;
    state.raw = null;
    state.smooth = null;
    state.found = false;
    state.dwell = null;
    state.lostFrames = 999;
    filterX.reset(); filterY.reset();

    startFrameCallbacks();
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        state.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) { /* opcional */ }
  }

  function describeError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'Permiso de cámara denegado. Habilitalo en los ajustes del navegador y recargá la página.';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No se encontró una cámara disponible.';
    if (name === 'NotReadableError') return 'La cámara está siendo usada por otra aplicación.';
    return (err && err.message) || 'No se pudo iniciar la cámara.';
  }

  // ---------- Exportar imagen ----------
  function exportImage() {
    if (!points.length) { toast('Todavía no hay puntos guardados', true); return; }
    if (!ensureProjectPhoto()) { toast('La cámara todavía no está lista', true); return; }

    const W = projPhoto.width, H = projPhoto.height;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    ctx.drawImage(projPhoto, 0, 0);

    const r = Math.max(6, Math.round(Math.max(W, H) * 0.011));
    points.forEach((p, i) => drawSavedPoint(ctx, p.x * W, p.y * H, r, i + 1, false));

    // Pie con cantidad de puntos y fecha
    const now = new Date();
    const label = `${active.name} · ${points.length} punto${points.length === 1 ? '' : 's'} · ${now.toLocaleString('es-AR')}`;
    const fs = Math.max(14, Math.round(H * 0.028));
    ctx.font = `600 ${fs}px system-ui, -apple-system, sans-serif`;
    const pad = fs * 0.6;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.fillRect(pad, H - fs - pad * 3, tw + pad * 2, fs + pad * 2);
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, pad * 2, H - pad * 2 - fs / 2);

    const pad2 = (n) => String(n).padStart(2, '0');
    const slug = active.name.normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40) || 'imagen';
    const name = `${slug}-${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}.png`;

    c.toBlob(async (blob) => {
      if (!blob) { toast('No se pudo crear la imagen', true); return; }
      const file = typeof File === 'function' ? new File([blob], name, { type: 'image/png' }) : null;
      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      // En iPhone, "Compartir" permite "Guardar imagen" en Fotos
      if (isIOS && file && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: active.name }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('Imagen exportada');
    }, 'image/png');
  }

  // ---------- Editor de puntos ----------
  function enterEdit() {
    if (!ensureProjectPhoto()) { toast('La cámara todavía no está lista', true); return; }
    edit.active = true;
    edit.selected = -1;
    edit.drag = null;
    state.found = false;
    state.dwell = null;
    mainBar.hidden = true;
    settingsEl.hidden = true;
    toggleSettingsBtn.classList.remove('active');
    editBar.hidden = false;
    overlay.classList.add('interactive');
    updateEditButtons();
  }

  function exitEdit() {
    edit.active = false;
    edit.drag = null;
    editBar.hidden = true;
    mainBar.hidden = false;
    overlay.classList.remove('interactive');
    state.lostFrames = 999;
  }

  function updateEditButtons() {
    deletePointBtn.disabled = edit.selected < 0;
    deletePointBtn.textContent = edit.selected >= 0 ? `Eliminar ${edit.selected + 1}` : 'Eliminar';
    clearPointsBtn.disabled = points.length === 0;
  }

  function pointerPos(e) {
    const rect = overlay.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function hitTest(x, y, m) {
    const tol = Math.max(24, savedRadius() + 14);
    let best = -1, bestD = tol;
    points.forEach((p, i) => {
      const s = toScreen(p.x * m.iw, p.y * m.ih, m);
      const d = Math.hypot(s.x - x, s.y - y);
      if (d <= bestD) { bestD = d; best = i; }
    });
    return best;
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (!edit.active || !projPhotoReady) return;
    e.preventDefault();
    const m = getMapping(projPhoto.width, projPhoto.height);
    const { x, y } = pointerPos(e);
    const idx = hitTest(x, y, m);
    if (idx >= 0) {
      edit.selected = idx;
      edit.drag = { idx, x0: x, y0: y, moved: false, id: e.pointerId };
      try { overlay.setPointerCapture(e.pointerId); } catch (_) {}
    } else {
      const n = toNormalized(x, y, m);
      if (n.x >= 0 && n.x <= 1 && n.y >= 0 && n.y <= 1) {
        points.push({ x: n.x, y: n.y });
        savePoints();
        edit.selected = points.length - 1;
        toast(`Punto ${points.length} agregado`);
      } else {
        edit.selected = -1;
      }
    }
    updateEditButtons();
  });

  overlay.addEventListener('pointermove', (e) => {
    const d = edit.drag;
    if (!edit.active || !d || d.id !== e.pointerId) return;
    const { x, y } = pointerPos(e);
    if (!d.moved && Math.hypot(x - d.x0, y - d.y0) < 6) return;
    d.moved = true;
    const n = toNormalized(x, y, getMapping(projPhoto.width, projPhoto.height));
    points[d.idx] = { x: clamp(n.x, 0, 1), y: clamp(n.y, 0, 1) };
  });

  const endDrag = (e) => {
    const d = edit.drag;
    if (!d || d.id !== e.pointerId) return;
    if (d.moved) savePoints();
    edit.drag = null;
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);

  deletePointBtn.addEventListener('click', () => {
    if (edit.selected < 0) return;
    const n = edit.selected + 1;
    points.splice(edit.selected, 1);
    edit.selected = -1;
    savePoints();
    updateEditButtons();
    toast(`Punto ${n} eliminado`, true);
  });

  clearPointsBtn.addEventListener('click', () => {
    if (!points.length) return;
    if (!confirm(`¿Borrar los ${points.length} puntos de "${active.name}"?`)) return;
    points.length = 0;
    edit.selected = -1;
    savePoints();
    updateEditButtons();
    toast('Puntos borrados', true);
  });

  doneEditBtn.addEventListener('click', exitEdit);
  openPointsBtn.addEventListener('click', enterEdit);
  exportBtn.addEventListener('click', exportImage);
  exportBtn2.addEventListener('click', exportImage);

  retakePhotoBtn.addEventListener('click', () => {
    if (!confirm(`¿Reemplazar la foto de "${active.name}" por lo que ve la cámara ahora? Los puntos se mantienen.`)) return;
    if (!capturePhoto()) { toast('La cámara todavía no está lista', true); return; }
    setProjectPhoto(photo);
    toast('Foto actualizada');
  });

  // ---------- Imágenes: elegir, crear, renombrar, borrar ----------
  async function setActive(p) {
    active = p;
    points = p.points;
    edit.selected = -1;
    state.highlight = null;
    state.dwell = null;
    projectNameEl.textContent = p.name;
    countEl.textContent = points.length;
    try { localStorage.setItem(ACTIVE_KEY, p.id); } catch (_) {}
    await loadProjectPhoto(p);
  }

  function formatDate(ts) {
    const d = new Date(ts);
    return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }) + ' ' +
      d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  }

  const ICON_EDIT = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  const ICON_TRASH = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/></svg>';

  function renderProjects() {
    projectList.textContent = '';
    const sorted = [...projects].sort((a, b) => b.updated - a.updated);
    for (const p of sorted) {
      const li = document.createElement('li');
      li.className = 'project' + (p === active ? ' active' : '');

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'project-open';
      let thumb;
      if (p.thumb) {
        thumb = document.createElement('img');
        thumb.src = p.thumb;
        thumb.alt = '';
      } else {
        thumb = document.createElement('div');
        thumb.textContent = 'Sin foto';
      }
      thumb.className = 'thumb';
      const info = document.createElement('div');
      info.className = 'project-info';
      const strong = document.createElement('strong');
      strong.textContent = p.name;  // textContent: el nombre nunca se interpreta como HTML
      const small = document.createElement('small');
      small.textContent = `${p.points.length} punto${p.points.length === 1 ? '' : 's'} · ${formatDate(p.updated)}`;
      if (p === active) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = ' · en uso';
        small.appendChild(tag);
      }
      info.append(strong, small);
      open.append(thumb, info);
      open.addEventListener('click', async () => {
        if (edit.active) exitEdit();
        await setActive(p);
        closeProjects();
        toast(`Usando "${p.name}"`, true);
      });

      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'btn icon';
      rename.setAttribute('aria-label', `Renombrar ${p.name}`);
      rename.innerHTML = ICON_EDIT;
      rename.addEventListener('click', () => {
        const name = askName('Nuevo nombre', p.name);
        if (!name) return;
        p.name = name;
        persist(p);
        if (p === active) projectNameEl.textContent = name;
        renderProjects();
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn icon danger';
      del.setAttribute('aria-label', `Borrar ${p.name}`);
      del.innerHTML = ICON_TRASH;
      del.addEventListener('click', async () => {
        if (!confirm(`¿Borrar "${p.name}" con sus ${p.points.length} puntos? No se puede deshacer.`)) return;
        projects = projects.filter((q) => q !== p);
        DB.del(p.id).catch(() => {});
        if (!projects.length) {
          const fresh = makeProject('Imagen 1');
          projects.push(fresh);
          persist(fresh);
        }
        if (p === active) {
          if (edit.active) exitEdit();
          await setActive([...projects].sort((a, b) => b.updated - a.updated)[0]);
        }
        renderProjects();
      });

      li.append(open, rename, del);
      projectList.appendChild(li);
    }
  }

  function askName(title, current) {
    const v = prompt(title, current);
    if (v === null) return null;
    const name = v.trim().slice(0, 60);
    if (!name) { toast('El nombre no puede estar vacío', true); return null; }
    return name;
  }

  function openProjects() {
    renderProjects();
    projectsSheet.hidden = false;
  }

  function closeProjects() { projectsSheet.hidden = true; }

  projectChip.addEventListener('click', openProjects);
  closeProjectsBtn.addEventListener('click', closeProjects);
  projectsSheet.addEventListener('click', (e) => { if (e.target === projectsSheet) closeProjects(); });

  newProjectBtn.addEventListener('click', async () => {
    const name = askName('Nombre de la nueva imagen', nextDefaultName());
    if (!name) return;
    const p = makeProject(name);
    projects.push(p);
    persist(p);
    if (edit.active) exitEdit();
    await setActive(p);
    closeProjects();
    toast(`"${name}" creada. Apuntá el láser para guardar puntos`, true);
  });

  /** Carga las imágenes guardadas (y migra la lista de puntos de la versión anterior). */
  async function initProjects() {
    await DB.open();
    try { projects = await DB.all(); } catch (_) { projects = []; }
    projects = projects.filter((p) => p && p.id && Array.isArray(p.points));

    let old = null;
    try { old = JSON.parse(localStorage.getItem(OLD_POINTS_KEY) || 'null'); } catch (_) {}
    if (Array.isArray(old) && old.length) {
      const p = makeProject(nextDefaultName(), old.filter((q) => q && isFinite(q.x) && isFinite(q.y)));
      projects.push(p);
      persist(p);
      try { localStorage.removeItem(OLD_POINTS_KEY); } catch (_) {}
    }

    if (!projects.length) {
      const p = makeProject('Imagen 1');
      projects.push(p);
      persist(p);
    }

    let id = null;
    try { id = localStorage.getItem(ACTIVE_KEY); } catch (_) {}
    const chosen = projects.find((p) => p.id === id) || [...projects].sort((a, b) => b.updated - a.updated)[0];
    await setActive(chosen);
    if (!DB.db) toast('Este navegador no permite guardar: los puntos se perderán al cerrar', true);
  }

  // ---------- Controles ----------
  function setRangeFill(input) {
    const p = ((input.value - input.min) / (input.max - input.min)) * 100;
    input.style.setProperty('--p', p + '%');
  }

  function syncControls() {
    sensInput.value = settings.sensitivity;
    dwellInput.value = settings.dwellSec;
    sizeInput.value = settings.circleSize;
    sensVal.textContent = settings.sensitivity;
    dwellVal.textContent = settings.dwellSec + ' s';
    sizeVal.textContent = settings.circleSize + ' px';
    [sensInput, dwellInput, sizeInput].forEach(setRangeFill);
  }

  sensInput.addEventListener('input', () => {
    settings.sensitivity = +sensInput.value;
    sensVal.textContent = settings.sensitivity;
    setRangeFill(sensInput);
    saveSettings();
  });

  dwellInput.addEventListener('input', () => {
    settings.dwellSec = +dwellInput.value;
    dwellVal.textContent = settings.dwellSec + ' s';
    setRangeFill(dwellInput);
    saveSettings();
  });

  sizeInput.addEventListener('input', () => {
    settings.circleSize = +sizeInput.value;
    sizeVal.textContent = settings.circleSize + ' px';
    setRangeFill(sizeInput);
    saveSettings();
  });

  toggleDetectBtn.addEventListener('click', () => {
    state.detecting = !state.detecting;
    toggleDetectBtn.textContent = state.detecting ? 'Pausar' : 'Reanudar';
    toggleDetectBtn.classList.toggle('off', !state.detecting);
    state.found = false;
    state.dwell = null;
    state.lostFrames = 999;
    if (state.detecting) bgReady = false;
  });

  toggleSettingsBtn.addEventListener('click', () => {
    settingsEl.hidden = !settingsEl.hidden;
    toggleSettingsBtn.classList.toggle('active', !settingsEl.hidden);
  });

  switchCamBtn.addEventListener('click', async () => {
    if (state.switching) return;
    state.switching = true;
    switchCamBtn.disabled = true;
    const previous = state.facing;
    state.facing = state.facing === 'environment' ? 'user' : 'environment';
    try {
      await startCamera();
    } catch (err) {
      state.facing = previous;
      try { await startCamera(); } catch (_) {}
      alert(describeError(err));
    } finally {
      state.switching = false;
      switchCamBtn.disabled = false;
    }
  });

  startBtn.addEventListener('click', async () => {
    startBtn.disabled = true;
    startError.hidden = true;
    try {
      await projectsReady;
      await startCamera();
      startScreen.hidden = true;
      requestWakeLock();
      if (!state.started) {
        state.started = true;
        requestAnimationFrame(loop);
      }
    } catch (err) {
      startError.textContent = describeError(err);
      startError.hidden = false;
    } finally {
      startBtn.disabled = false;
    }
  });

  window.addEventListener('resize', resizeOverlay);
  window.addEventListener('orientationchange', () => setTimeout(resizeOverlay, 200));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.started) {
      requestWakeLock();
      bgReady = false;
      if (video.paused && video.srcObject) video.play().catch(() => {});
    }
  });

  // ---------- Inicio ----------
  syncControls();
  resizeOverlay();
  const projectsReady = initProjects();
})();
