"use strict";

/* ============================================================
   Mi Periódico — lector de noticias diario
   Lee las ediciones que genera scripts/fetch_news.py en data/

   Páginas (en la dirección, para que funcione el botón «atrás»):
     #/                portada por bloques
     #/s/<categoría>   una sección
     #/guardadas       noticias guardadas
     #/medios          lista de medios y su orientación
     #/medio/<id>      noticias de un medio
     #/etiquetas       cómo leer la orientación y las etiquetas
     #/ajustes         ajustes
   ============================================================ */

const PAGE = 24;
const TZ = "Europe/Madrid";

const $ = (sel) => document.querySelector(sel);
const els = {
  page: $("#page"),
  sentinel: $("#sentinel"),
  appbarTitle: $("#appbar-title"),
  tabbar: $("#tabbar"),
  btnMenu: $("#btn-menu"),
  drawer: $("#drawer"),
  drawerBody: $("#drawer-body"),
  drawerDate: $("#drawer-date"),
  sheet: $("#sheet"),
  sheetTitle: $("#sheet-title"),
  sheetBody: $("#sheet-body"),
  sheetFoot: $("#sheet-foot"),
  search: $("#search"),
  searchInput: $("#search-input"),
  searchClose: $("#search-close"),
  btnSearch: $("#btn-search"),
  toast: $("#toast"),
  toastText: $("#toast-text"),
  toastAction: $("#toast-action"),
  install: $("#install"),
  installText: $("#install-text"),
  installBtn: $("#install-btn"),
  installClose: $("#install-close"),
};

/* ---------- almacenamiento local (con tolerancia a fallos) ---------- */

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sin espacio o modo privado */ }
  },
};

const HOME_BLOCKS = ["politica", "internacional", "economia", "tecnologia", "ciberseguridad", "vulnerabilidades", "videojuegos", "deportes"];
const DEFAULT_SETTINGS = {
  zoom: 1, english: true, hideAds: true, autoFilter: 0.85,
  theme: "auto", images: true, forYou: true, pickSource: true,
  homeBlocks: HOME_BLOCKS, tabs: ["politica", "tecnologia", "videojuegos"],
};

const state = {
  index: null,
  day: null,            // "AAAA-MM-DD"
  edition: null,        // { date, updated, items }
  route: { name: "home" },
  filters: { source: "all", lean: "all", kind: "all" },
  query: "",
  list: [],
  shown: 0,
  lead: true,
  lastCheck: 0,
  settings: { ...DEFAULT_SETTINGS, ...store.get("settings", {}) },
};

let saved = store.get("saved", {});        // id -> noticia

/* Tu espacio: nombre, temas y medios que sigues */
let profile = { name: "", terms: [], sources: [], ...store.get("profile", {}) };
let followCache = null;
function saveProfile() {
  store.set("profile", profile);
  followCache = null;
}
/** El tema o medio que sigues y aparece en la noticia, o null. */
function followMatch(it, termsOnly = false) {
  if (!followCache) {
    followCache = profile.terms.map((t) => [t, new RegExp(`(^|[^a-z0-9ñ])${normalize(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9ñ])`)]);
  }
  if (!termsOnly && profile.sources.includes(it.source)) return sourceById(it.source).name;
  if (!followCache.length) return null;
  const hay = normalize(`${it.title} ${it.summary || ""}`);
  for (const [t, re] of followCache) if (re.test(hay)) return t;
  return null;
}

/* Lo que la persona ha pedido no ver («No me interesa») */
let muted = { dismissed: {}, terms: [], sources: [], allow: [], labels: {}, ...store.get("muted", {}) };
const termLabel = (t) => muted.labels?.[t] || t;
function saveMuted() {
  store.set("muted", muted);
  modelCache = null;
  reasonCache = { edition: null, map: new Map() };
}
let read = new Set(store.get("read", []));  // ids leídas

/* Novedades: las noticias que no estaban la última vez que abriste la app */
const lastVisit = store.get("lastVisit", null);        // { at, ids }
const knownIds = new Set(lastVisit?.ids || []);
const isNew = (it) => Boolean(lastVisit) && !knownIds.has(it.id) && !read.has(it.id) &&
  state.day === state.index?.days[0]?.date && new Date(it.date) > lastVisit.at - 3 * 3.6e6;
function rememberVisit() {
  const today = state.index?.days[0]?.date;
  if (!state.edition || state.day !== today) return;
  const ids = [...knownIds, ...state.edition.items.map((i) => i.id)];
  store.set("lastVisit", { at: Date.now(), ids: [...new Set(ids)].slice(-4000) });
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") rememberVisit(); });
window.addEventListener("pagehide", rememberVisit);

/* Noticias que abres: el filtro automático las usa como ejemplos de lo que sí te interesa */
let liked = store.get("liked", []);

const sample = (it) => ({ id: it.id, title: it.title, summary: (it.summary || "").slice(0, 200),
  source: it.source, cats: catsOf(it), kind: it.kind || "" });

function markRead(it) {
  if (read.has(it.id)) return;
  read.add(it.id);
  store.set("read", [...read].slice(-1500));
  liked = [...liked.filter((x) => x.id !== it.id), sample(it)].slice(-600);
  store.set("liked", liked);
  modelCache = null; // se reentrena en el próximo pintado (no oculta nada de la página que estás leyendo)
}

/* ---------- filtro automático (Naive Bayes entrenado en el propio móvil) ----------
   Ejemplos negativos: lo que marcas como «No me interesa».
   Ejemplos positivos: lo que abres, guardas o rescatas de «Ocultas».
   Para cada noticia calcula la probabilidad de que no te interese. */

const MIN_EXAMPLES = 5;
const FILTER_LEVELS = [[0, "Desactivado"], [0.92, "Suave"], [0.85, "Normal"], [0.75, "Estricto"]];

function features(it) {
  const f = new Set();
  for (const w of tokens(it.title)) f.add("w:" + w);
  for (const w of tokens(it.summary || "")) f.add("w:" + w);
  f.add("s:" + it.source);
  for (const c of it.cats || catsOf(it)) f.add("c:" + c);
  if (it.kind) f.add("k:" + it.kind);
  return f;
}

let modelCache = null;
function model() {
  if (modelCache !== null) return modelCache || null;
  const neg = Object.values(muted.dismissed);
  const pos = [...liked, ...Object.values(saved)];
  if (neg.length < MIN_EXAMPLES || pos.length < MIN_EXAMPLES) { modelCache = false; return null; }
  const count = (list) => {
    const m = new Map();
    for (const it of list) for (const f of features(it)) m.set(f, (m.get(f) || 0) + 1);
    return m;
  };
  const cn = count(neg), cp = count(pos);
  modelCache = { cn, cp, nn: neg.length, np: pos.length };
  return modelCache;
}

/** Probabilidad (0-1) de que la noticia no te interese; null si el filtro aún no tiene ejemplos. */
function junkProb(it) {
  const m = model();
  if (!m) return null;
  // Bernoulli simplificado: solo las características presentes, con suavizado de Laplace
  let logit = Math.log(m.nn / m.np);
  for (const f of features(it)) {
    const seenN = m.cn.get(f) || 0, seenP = m.cp.get(f) || 0;
    // Solo cuenta lo visto al menos dos veces: lo nunca visto empujaría hacia la clase pequeña,
    // y lo visto una vez es casi siempre casualidad
    if (seenN + seenP < 2) continue;
    const pn = ((m.cn.get(f) || 0) + 1) / (m.nn + 2);
    const pp = ((m.cp.get(f) || 0) + 1) / (m.np + 2);
    // Las secciones y tipos son muy amplios: pesan menos que las palabras y el medio
    logit += Math.log(pn / pp) * (f[0] === "c" || f[0] === "k" ? 0.75 : 1);
  }
  return 1 / (1 + Math.exp(-logit));
}

/** Rasgos que el filtro más asocia con lo que no te interesa, para enseñarlos. */
function junkSignals(limit = 10) {
  const m = model();
  if (!m) return [];
  const out = [];
  for (const [f, n] of m.cn) {
    if (n < 2) continue;
    const ratio = Math.log(((n + 1) / (m.nn + 2)) / (((m.cp.get(f) || 0) + 1) / (m.np + 2)));
    if (ratio > 0.7) out.push([f, ratio]);
  }
  out.sort((a, b) => b[1] - a[1]);
  return out.slice(0, limit).map(([f]) => {
    const [type, value] = [f.slice(0, 1), f.slice(2)];
    if (type === "s") return sourceById(value).name;
    if (type === "c") return catName(value);
    if (type === "k") return KIND_TAGS[value] || value;
    return value;
  });
}

/* ---------- formato de fechas ---------- */

const fmtLong = new Intl.DateTimeFormat("es-ES", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: TZ });
const fmtDay = new Intl.DateTimeFormat("es-ES", { weekday: "long", day: "numeric", month: "long", timeZone: TZ });
const fmtChip = new Intl.DateTimeFormat("es-ES", { weekday: "short", day: "numeric", timeZone: TZ });
const fmtTime = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const fmtShort = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: TZ });
const rtf = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

const dayKey = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d); // AAAA-MM-DD
const fromKey = (k) => new Date(`${k}T12:00:00Z`);
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const normalize = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

function relTime(iso) {
  const date = new Date(iso);
  const mins = Math.round((Date.now() - date) / 60000);
  if (mins < 1) return "ahora";
  if (mins < 60) return rtf.format(-mins, "minute");
  if (mins < 60 * 12) return rtf.format(-Math.round(mins / 60), "hour");
  return fmtShort.format(date);
}

function dayLabel(key, long = false) {
  if (key === dayKey(new Date())) return "Hoy";
  if (key === dayKey(new Date(Date.now() - 864e5))) return "Ayer";
  return capitalize((long ? fmtDay : fmtChip).format(fromKey(key)).replace(".", ""));
}

/* ---------- utilidades de pintado ---------- */

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style") node.style.cssText = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

function svg(path, cls) {
  const wrap = document.createElement("span");
  wrap.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"${cls ? ` class="${cls}"` : ""}>${path}</svg>`;
  return wrap.firstChild;
}

const ICONS = {
  home: '<path d="M4 5h13v14H6a2 2 0 0 1-2-2zM17 9h3v8a2 2 0 0 1-2 2M7 9h7M7 12.5h7M7 16h4"/>',
  politica: '<path d="M3 9.5 12 4l9 5.5M5.5 10.5v7M9.8 10.5v7M14.2 10.5v7M18.5 10.5v7M3.5 20h17"/>',
  tecnologia: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5"/>',
  videojuegos: '<path d="M7.5 8h9a4.5 4.5 0 0 1 4.3 5.8l-1 3.4a2 2 0 0 1-3.4.8L14.5 16h-5l-1.9 2a2 2 0 0 1-3.4-.8l-1-3.4A4.5 4.5 0 0 1 7.5 8z"/><path d="M8 11v3M6.5 12.5h3M15.5 12h.01M17.5 13.5h.01"/>',
  guardadas: '<path d="M6.5 3.5h11v17l-5.5-4-5.5 4z"/>',
  hemeroteca: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/>',
  medios: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  etiquetas: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  ajustes: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  filtro: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  up: '<path d="m6 15 6-6 6 6"/>',
  compartir: '<circle cx="17.5" cy="5.5" r="2.5"/><circle cx="6.5" cy="12" r="2.5"/><circle cx="17.5" cy="18.5" r="2.5"/><path d="m8.7 10.7 6.6-3.9M8.7 13.3l6.6 3.9"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/>',
  yo: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  estrella: '<path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  seccion: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 9h8M8 12.5h8M8 16h5"/>',
  internacional: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.5 5.4 3.5 8.5s-1 5.9-3.5 8.5c-2.5-2.6-3.5-5.4-3.5-8.5s1-5.9 3.5-8.5"/>',
  economia: '<path d="M4 19.5h16M6.5 16v-4M11 16V8M15.5 16v-6M20 5l-4.5 4-3-2.5L6.5 11"/>',
  deportes: '<circle cx="12" cy="12" r="8.5"/><path d="m12 7.5 4 3-1.5 4.5h-5L8 10.5zM12 3.5v4M20 10l-4 .5M17 19l-2.5-4M7 19l2.5-4M4 10l4 .5"/>',
  ciberseguridad: '<path d="M12 3.5 19.5 6v5.5c0 4.5-3.2 7.8-7.5 9-4.3-1.2-7.5-4.5-7.5-9V6z"/><path d="m9 12 2 2 4-4"/>',
  vulnerabilidades: '<path d="M12 3.5 19.5 6v5.5c0 4.5-3.2 7.8-7.5 9-4.3-1.2-7.5-4.5-7.5-9V6z"/><path d="M12 8.5v4.5M12 16v.01"/>',
  ia: '<path d="M12 4l1.8 4.7L18.5 10.5l-4.7 1.8L12 17l-1.8-4.7L5.5 10.5l4.7-1.8zM18.5 16l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>',
  moviles: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 17.5h2"/>',
  ocultas: '<path d="M3.5 3.5l17 17M10.6 6.1A9.6 9.6 0 0 1 12 6c5 0 8.4 4.2 9.4 6-.4.8-1.3 2-2.5 3.2M6.4 7.7C4.5 9 3.1 11 2.6 12c1 1.8 4.4 6 9.4 6 1.7 0 3.2-.5 4.5-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
};

/* ---------- datos ---------- */

async function getJSON(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

const sourceById = (id) => state.index?.sources.find((s) => s.id === id) || { id, name: id };

const FALLBACK_CATS = {
  actualidad: "Actualidad", politica: "Política", tecnologia: "Tecnología", ia: "IA",
  ciberseguridad: "Ciberseguridad", brechas: "Data breaches", leaks: "Leaks", videojuegos: "Videojuegos",
  moviles: "Móviles y gadgets", internacional: "Internacional", economia: "Economía", deportes: "Deportes",
};
const catById = (id) => state.index?.categories?.find((c) => c.id === id) || { id, name: FALLBACK_CATS[id] || id };
const catName = (id) => (id === "all" ? "Todas las noticias" : catById(id).name);
const childrenOf = (id) => (state.index?.categories || []).filter((c) => c.parent === id);

/** Categorías de una noticia (las ediciones antiguas no las traen: usamos la de su fuente). */
function catsOf(it) {
  if (it.cats) return it.cats;
  const src = sourceById(it.source);
  return Array.isArray(src.category) ? src.category : src.category ? [src.category] : [];
}
const inCat = (it, cat) => cat === "all" || catsOf(it).includes(cat);

/* ---------- noticias ocultas ---------- */

const AD_KINDS = { patrocinado: "Publicidad", oferta: "Oferta o chollo", menor: "Poco relevante" };

let reasonCache = { edition: null, map: new Map() };

/** Motivo por el que una noticia se oculta, o "" si se muestra. */
function hiddenReason(it) {
  if (reasonCache.edition !== state.edition) reasonCache = { edition: state.edition, map: new Map() };
  const cache = reasonCache.map;
  if (cache.has(it.id)) return cache.get(it.id);
  let reason = "";
  if (muted.dismissed[it.id]) reason = "No te interesa";
  else if (muted.allow.includes(it.id)) reason = "";
  else if (state.settings.hideAds && AD_KINDS[it.kind]) reason = AD_KINDS[it.kind];
  else if (muted.sources.includes(it.source)) reason = `Medio silenciado: ${sourceById(it.source).name}`;
  else {
    const tok = tokens(it.title);
    const term = muted.terms.find((t) => tok.has(t));
    if (term) reason = `Tema silenciado: ${termLabel(term)}`;
    else {
      for (const d of Object.values(muted.dismissed)) {
        const dt = tokens(d.title);
        let shared = 0;
        for (const w of tok) if (dt.has(w)) shared++;
        if (shared >= 3 && shared / Math.min(tok.size, dt.size || 1) >= 0.5) { reason = "Parecida a una que ocultaste"; break; }
      }
      const level = state.settings.autoFilter;
      if (!reason && level) {
        const p = junkProb(it);
        if (p != null && p >= level) reason = `El filtro cree que no te interesa: ${Math.round(p * 100)} %`;
      }
    }
  }
  cache.set(it.id, reason);
  return reason;
}

const langOk = (i) => state.settings.english || (sourceById(i.source).lang || "es") === "es";

/** Noticias de la edición que se pueden mostrar según los ajustes y lo silenciado. */
function visibleItems() {
  return (state.edition?.items || []).filter((i) => langOk(i) && !hiddenReason(i));
}

const hiddenItems = () => (state.edition?.items || []).filter((i) => langOk(i) && hiddenReason(i));

/** Palabras del titular que se pueden silenciar, primero nombres propios: [normalizada, tal cual]. */
function suggestTerms(title) {
  const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const proper = words.slice(1).filter((w) => /^\p{Lu}/u.test(w));
  const rest = words.filter((w) => !proper.includes(w)).sort((a, b) => b.length - a.length);
  const out = [];
  for (const w of [...proper, ...rest]) {
    const n = normalize(w);
    if (n.length > 3 && !STOP.has(n) && !out.some(([x]) => x === n)) out.push([n, w]);
    if (out.length === 3) break;
  }
  return out;
}

function openDismissSheet(it, node) {
  const src = sourceById(it.source);
  const done = (msg, undo) => {
    saveMuted();
    els.sheet.close();
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
    toast(msg, { label: "Deshacer", run: () => { undo(); saveMuted(); render(); window.scrollTo(0, y); } });
  };
  const option = (label, hint, run) => el("button", { class: "option", onclick: run },
    el("span", {}, label, hint ? el("small", {}, hint) : null));

  openSheet("No me interesa", [
    el("p", { class: "sheet-note" }, "Lo que ocultes queda guardado en «Ocultas», en el menú, por si quieres recuperarlo."),
    el("div", { class: "option-list" },
      option("Ocultar esta noticia", "También se ocultarán las que cuenten lo mismo", () => {
        muted.dismissed[it.id] = { ...sample(it), link: it.link, date: it.date };
        liked = liked.filter((x) => x.id !== it.id);
        store.set("liked", liked);
        const ids = Object.keys(muted.dismissed);
        if (ids.length > 400) delete muted.dismissed[ids[0]];
        done("Noticia ocultada", () => { delete muted.dismissed[it.id]; });
      }),
      ...suggestTerms(it.title).map(([term, label]) => option(`Menos sobre «${label}»`, "Oculta las noticias con esta palabra en el titular", () => {
        muted.terms.push(term);
        muted.labels = { ...muted.labels, [term]: label };
        done(`Ocultaremos noticias sobre «${label}»`, () => { muted.terms = muted.terms.filter((t) => t !== term); });
      })),
      option(`Menos de ${src.name}`, "Oculta todas las noticias de este medio", () => {
        muted.sources.push(it.source);
        done(`Ocultaremos ${src.name}`, () => { muted.sources = muted.sources.filter((s) => s !== it.source); });
      })),
  ]);
}

const countIn = (cat) => visibleItems().filter((i) => inCat(i, cat)).length;

async function loadIndex() {
  state.index = await getJSON("data/index.json");
  state.lastCheck = Date.now();
}

async function loadDay(key) {
  state.day = key;
  state.edition = null;
  renderSkeleton();
  try {
    state.edition = await getJSON(`data/${key}.json`);
  } catch {
    state.edition = { date: key, items: [] };
  }
  render();
}

/* ---------- orientación de los medios ---------- */

const LEANS = [
  { id: "izquierda", name: "Izquierda" },
  { id: "centroizquierda", name: "Centroizquierda" },
  { id: "centro", name: "Centro" },
  { id: "centroderecha", name: "Centroderecha" },
  { id: "derecha", name: "Derecha" },
];
const leanPos = (id) => LEANS.findIndex((l) => l.id === id);
const leanName = (id) => LEANS.find((l) => l.id === id)?.name || "";
const LEAN_CATS = new Set(["politica", "actualidad", "all"]);
const TYPE_TAGS = { propaganda: "Propaganda", publico: "Medio público", agencia: "Agencia" };
const KIND_TAGS = { opinion: "Opinión", patrocinado: "Patrocinado", oferta: "Oferta", menor: "Poco relevante" };

function leanBar(src, mini = false) {
  if (!src.lean) return null;
  const pos = leanPos(src.lean);
  const label = `${src.name}: ${leanName(src.lean).toLowerCase()}` +
    (src.lean_basis === "estimacion" ? " (estimación)" : " (según estudios de audiencia)");
  return el("span", { class: "lean-bar" + (mini ? " mini" : ""), role: "img", "aria-label": label, title: label },
    ...LEANS.map((_, i) => el("i", { class: i === pos ? "on" : null })));
}

const leanSwatch = (id) => el("span", { class: "lean-bar mini", "aria-hidden": "true" },
  ...LEANS.map((_, i) => el("i", { class: i === leanPos(id) ? "on" : null })));

/* Agrupa titulares parecidos de distintos medios («Cómo lo cuentan otros») */
const STOP = new Set(("para como tras sobre entre desde hasta este esta estos estas pero porque cuando donde " +
  "todo todos toda todas anos dice segun hace puede sera sido tiene tienen nuevo nueva ante contra solo " +
  "mas menos muy otra otro otros otras cada ahora hacer hecho ser estan esta fue han hay sus del las los una " +
  "unos unas que con por sin les nos asi aunque mientras como quien cual " +
  // inglés (fuentes de tecnología y videojuegos) y restos de los feeds
  "with that this from have will your their about after into more than what when which were been " +
  "says said post appeared first read full story also just like they them there here").split(" "));

const tokens = (title) =>
  new Set(normalize(title).split(/[^a-z0-9ñ]+/).filter((w) => w.length > 3 && !STOP.has(w)));

let versionsCache = { edition: null, map: new Map() };
function versionsOf(it) {
  if (versionsCache.edition !== state.edition) {
    const pool = (state.edition?.items || [])
      .filter((i) => catsOf(i).includes("politica") && sourceById(i.source).lean && i.kind !== "patrocinado")
      .map((i) => ({ it: i, tok: tokens(i.title) }));
    const map = new Map();
    for (const a of pool) {
      const matches = [];
      for (const b of pool) {
        if (a === b || a.it.source === b.it.source) continue;
        let shared = 0;
        for (const w of a.tok) if (b.tok.has(w)) shared++;
        const score = shared / Math.min(a.tok.size, b.tok.size || 1);
        if (shared >= 3 && score >= 0.45) matches.push({ it: b.it, score });
      }
      // Una versión por medio, priorizando orientaciones distintas a la del original
      matches.sort((x, y) => y.score - x.score);
      const bySource = new Map();
      for (const m of matches) if (!bySource.has(m.it.source)) bySource.set(m.it.source, m.it);
      const own = leanPos(sourceById(a.it.source).lean);
      const dist = (x) => Math.abs(leanPos(sourceById(x.source).lean) - own);
      const list = [...bySource.values()].sort((x, y) => dist(y) - dist(x)).slice(0, 4);
      if (list.length) map.set(a.it.id, list);
    }
    versionsCache = { edition: state.edition, map };
  }
  return versionsCache.map.get(it.id) || [];
}

/* ---------- lo importante hoy ---------- */

/*
 * Agrupa las noticias que cuentan la misma historia en distintos medios y ordena las historias por
 * cuántos medios la cubren. Las palabras se ponderan por rareza (IDF): «Gobierno» o «España» casi no
 * cuentan y «Delcy» o «FortiOS» mucho.
 */
let storiesCache = { edition: null, list: [], byId: new Map() };
function stories() {
  if (storiesCache.edition === state.edition) return storiesCache.list;
  const pool = (state.edition?.items || [])
    .filter((i) => !i.kind && !catsOf(i).includes("vulnerabilidades"))
    .map((it) => ({ it, tok: [...tokens(it.title)] }))
    .filter((x) => x.tok.length >= 3);
  const df = new Map();
  for (const x of pool) for (const w of x.tok) df.set(w, (df.get(w) || 0) + 1);
  const N = pool.length || 1;
  const idf = (w) => Math.log(N / (df.get(w) || 1));
  for (const x of pool) { x.w = new Map(x.tok.map((w) => [w, idf(w)])); x.total = [...x.w.values()].reduce((a, b) => a + b, 0); }

  // Índice invertido: solo se comparan titulares que comparten alguna palabra no demasiado común
  const index = new Map();
  pool.forEach((x, i) => { for (const w of x.tok) if (df.get(w) < N * 0.03) (index.get(w) || index.set(w, []).get(w)).push(i); });
  const parent = pool.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const strength = new Float64Array(pool.length);
  pool.forEach((a, i) => {
    const seen = new Set();
    for (const w of a.tok) for (const j of index.get(w) || []) {
      if (j <= i || seen.has(j)) continue;
      seen.add(j);
      const b = pool[j];
      if (a.it.source === b.it.source) continue;
      let shared = 0, n = 0;
      for (const [t, v] of a.w) if (b.w.has(t)) { shared += v; n++; }
      const score = shared / Math.min(a.total, b.total);
      if (n >= 3 && score >= 0.5) {
        parent[find(i)] = find(j);
        strength[i] += score; strength[j] += score;
      }
    }
  });

  const groups = new Map();
  pool.forEach((x, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push({ ...x, s: strength[i] }); });
  const all = [...groups.values()]
    .map((g) => ({ members: g.sort((a, b) => b.s - a.s).map((x) => x.it) }))
    .map((g) => ({ ...g, sources: new Set(g.members.map((m) => m.source)).size }));
  // Para el menú de medios: cada noticia apunta a su historia si la cuenta más de un medio
  const byId = new Map();
  for (const g of all) if (g.sources >= 2) for (const m of g.members) byId.set(m.id, g.members);
  const list = all.filter((g) => g.sources >= 3);
  storiesCache = { edition: state.edition, list, byId };
  return list;
}

/**
 * Los medios que cuentan la misma noticia, uno por medio y empezando por la propia: la historia
 * agrupada de «Lo importante hoy» más las versiones de «Cómo lo cuentan otros».
 */
function coverageOf(it) {
  stories();
  const bySource = new Map([[it.source, it]]);
  for (const m of [...(storiesCache.byId.get(it.id) || []), ...versionsOf(it)]) {
    if (!bySource.has(m.source) && langOk(m) && !hiddenReason(m)) bySource.set(m.source, m);
  }
  return [...bySource.values()];
}

/** Hoja para elegir en qué medio leer una noticia y comparar cómo la titula cada uno. */
function openCoverageSheet(it, cover, card) {
  const [own, ...rest] = cover;
  // Primero los medios con orientación conocida, de izquierda a derecha; luego el resto, lo más reciente antes
  const lean = (m) => { const p = leanPos(sourceById(m.source).lean); return p < 0 ? 99 : p; };
  rest.sort((a, b) => lean(a) - lean(b) || b.date.localeCompare(a.date));
  const row = (m) => {
    const src = sourceById(m.source);
    return el("a", {
      class: "cover-row" + (read.has(m.id) ? " read" : ""), href: m.link, target: "_blank", rel: "noopener noreferrer",
      onclick: () => { markRead(m); markRead(it); card?.classList.add("read"); els.sheet.close(); },
    },
      el("div", { class: "meta" },
        el("span", { class: "source", style: src.color ? `--c:${src.color}` : null }, src.name),
        src.lang && src.lang !== "es" ? el("span", { class: "lang" }, src.lang) : null,
        leanBar(src),
        el("span", {}, "·"),
        el("time", { datetime: m.date }, relTime(m.date)),
        src.type === "propaganda" ? el("span", { class: "tag propaganda" }, TYPE_TAGS.propaganda) : null,
        m === it ? el("span", { class: "cover-own" }, "El que has tocado") : null),
      el("span", { class: "cover-title" }, m.title));
  };
  const leans = new Set(cover.map((m) => sourceById(m.source).lean).filter(Boolean));
  openSheet(`La cuentan ${cover.length} medios`, [
    el("p", { class: "sheet-note" }, "Elige en cuál quieres leerla. Cada uno la titula a su manera: compara antes de quedarte con una versión." +
      (leans.size >= 2 ? " Las barras indican la orientación de cada medio." : "")),
    el("div", { class: "cover-list" }, row(own), ...rest.map(row)),
  ]);
}

const editionEnd = () => {
  const items = state.edition?.items || [];
  return items.length ? new Date(items.reduce((a, m) => (m.date > a ? m.date : a), "")) : new Date();
};

/** Las historias de hoy que más medios cubren, ya sin lo que tienes oculto. */
function topStories(limit = 30) {
  return stories().map((g) => {
    const members = g.members.filter((m) => langOk(m) && !hiddenReason(m));
    const bySource = new Map();
    for (const m of members) if (!bySource.has(m.source)) bySource.set(m.source, m);
    const others = [...bySource.values()];
    // Portada de la historia: la más representativa, mejor en español y con foto
    const rep = others.find((m) => m.image && (sourceById(m.source).lang || "es") === "es") ||
      others.find((m) => m.image) || others[0];
    const newest = members.reduce((a, m) => (m.date > a ? m.date : a), "");
    return { rep, others: others.filter((m) => m !== rep), n: others.length, newest };
  })
    .filter((g) => g.n >= 3)
    .map((g) => {
      // Más medios = más importante; lo reciente pesa más (la mitad cada 36 horas)
      const age = (editionEnd() - new Date(g.newest)) / 3.6e6;
      return { ...g, score: g.n * 0.5 ** (Math.max(0, age) / 36) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function storyGroupNode(g, { lead = false } = {}) {
  const node = storyNode(g.rep, { lead, compact: !lead, versions: false, coverTag: false });
  node.append(el("div", { class: "coverage" },
    el("span", { class: "coverage-n" }, `${g.n} medios`),
    ...g.others.slice(0, 6).map((m) => el("a", { class: "coverage-src", href: m.link, target: "_blank", rel: "noopener",
      onclick: () => markRead(m) }, sourceById(m.source).name || m.source)),
    g.others.length > 6 ? el("span", { class: "coverage-more" }, `+${g.others.length - 6}`) : null));
  return node;
}

function pageImportant() {
  const list = topStories(30);
  state.list = [];
  return [
    el("div", { class: "section-head" },
      el("h2", { class: "section-title" }, "Lo importante hoy"),
      editionBar(),
      el("p", { class: "section-intro" }, "Las historias que cuentan más medios a la vez, de más a menos. " +
        "Debajo de cada una, los otros medios que la cubren.")),
    el("div", { class: "list" }, ...list.map((g, i) => storyGroupNode(g, { lead: i === 0 }))),
    !list.length ? emptyNode("Aún no hay historias destacadas", "Ninguna noticia de este día la cuentan tres medios o más.") : null,
  ];
}

/* ---------- tarjeta de noticia ---------- */

const SEVERITY_TAGS = { critica: "Crítica", alta: "Alta", media: "Media", baja: "Baja" };
/** Etiquetas de las vulnerabilidades: gravedad CVSS, explotada (CISA KEV) y uso en ransomware. */
function cveTags(it) {
  return [
    it.severity ? el("span", { class: "tag sev-" + it.severity, title: "Puntuación CVSS" },
      `${SEVERITY_TAGS[it.severity] || it.severity}${it.score ? " " + it.score.toFixed(1) : ""}`) : null,
    it.kev ? el("span", { class: "tag kev", title: "En el catálogo de CISA de vulnerabilidades explotadas" }, "Explotada") : null,
    it.ransomware ? el("span", { class: "tag kev" }, "Ransomware") : null,
  ];
}

function storyNode(it, { lead = false, compact = false, versions = true, hidden = false, coverTag = true } = {}) {
  const src = sourceById(it.source);
  const cover = state.settings.pickSource !== false ? coverageOf(it) : [];
  const isSaved = Boolean(saved[it.id]);
  const hasImg = Boolean(it.image) && state.settings.images !== false;
  const tags = [
    src.type === "propaganda" ? el("span", { class: "tag propaganda" }, TYPE_TAGS.propaganda) : null,
    KIND_TAGS[it.kind] ? el("span", { class: "tag " + it.kind }, KIND_TAGS[it.kind]) : null,
    ...cveTags(it),
    followMatch(it, true) ? el("span", { class: "tag follow" }, "Sigues: " + followMatch(it, true)) : null,
    cover.length > 1 && coverTag ? el("span", { class: "tag multi", title: "Varios medios cuentan esta noticia" }, `${cover.length} medios`) : null,
  ].filter(Boolean);

  const img = hasImg
    ? el("img", {
        class: "thumb", src: it.image, alt: "", loading: lead ? "eager" : "lazy",
        decoding: "async", referrerpolicy: "no-referrer",
        onerror: (e) => { e.target.closest(".story")?.classList.add("no-img"); e.target.remove(); },
      })
    : null;

  const saveBtn = el("button", {
    class: "icon-btn small save",
    "aria-label": isSaved ? "Quitar de guardadas" : "Guardar noticia",
    "aria-pressed": String(isSaved),
    onclick: (e) => { e.preventDefault(); toggleSave(it, e.currentTarget); },
  }, svg(ICONS.guardadas));

  const dismissBtn = hidden ? null : el("button", {
    class: "icon-btn small dismiss", "aria-label": "No me interesa",
    onclick: (e) => { e.preventDefault(); openDismissSheet(it, e.currentTarget.closest(".story")); },
  }, svg(ICONS.ocultas));

  const shareBtn = el("button", {
    class: "icon-btn small share", "aria-label": "Compartir noticia",
    onclick: (e) => { e.preventDefault(); shareStory(it); },
  }, svg(ICONS.compartir));

  const reasonRow = hidden ? el("div", { class: "hidden-reason" },
    el("span", {}, hiddenReason(it)),
    el("button", {
      class: "btn ghost small", onclick: () => {
        if (muted.dismissed[it.id]) delete muted.dismissed[it.id];
        else muted.allow = [...muted.allow.slice(-300), it.id];
        // Rescatar una noticia enseña al filtro que eso sí te interesa
        liked = [...liked.filter((x) => x.id !== it.id), sample(it)].slice(-600);
        store.set("liked", liked);
        saveMuted();
        render();
        toast("Volverá a aparecer en su sección");
      },
    }, "Volver a mostrar")) : null;

  const link = el("a", {
    href: it.link, target: "_blank", rel: "noopener noreferrer",
    onclick: (e) => {
      // Si la cuentan varios medios, eliges en cuál leerla (una pulsación larga sigue abriendo el enlace)
      if (cover.length > 1) { e.preventDefault(); openCoverageSheet(it, cover, link.closest(".story")); return; }
      markRead(it); link.closest(".story")?.classList.add("read");
    },
  },
    el("div", { class: "meta" },
      isNew(it) ? el("span", { class: "new-dot", title: "Nueva desde tu última visita" }) : null,
      el("span", { class: "source", style: src.color ? `--c:${src.color}` : null }, src.name),
      src.lang && src.lang !== "es" ? el("span", { class: "lang", title: "Noticia en inglés" }, src.lang) : null,
      leanBar(src),
      el("span", {}, "·"),
      el("time", { datetime: it.date }, relTime(it.date))),
    tags.length ? el("div", { class: "tags" }, tags) : null,
    el("h2", {}, it.title),
    it.summary && it.summary.length >= 25 && !compact ? el("p", {}, it.summary) : null,
    img);

  const vers = versions && !compact ? versionsOf(it) : [];
  const others = vers.length
    ? el("div", { class: "versions" },
        el("span", { class: "versions-label" }, "Cómo lo cuentan otros:"),
        ...vers.map((v) => {
          const vs = sourceById(v.source);
          return el("a", {
            href: v.link, target: "_blank", rel: "noopener noreferrer", title: v.title,
            onclick: () => markRead(v),
          }, leanBar(vs), vs.name);
        }))
    : null;

  return el("article", {
    class: ["story", lead && "lead", compact && "compact", !hasImg && "no-img", read.has(it.id) && "read"]
      .filter(Boolean).join(" "),
  }, link, others, reasonRow, dismissBtn, shareBtn, saveBtn);
}

async function shareStory(it) {
  const data = { title: it.title, text: `${it.title} (${sourceById(it.source).name || ""})`, url: it.link };
  if (navigator.share) {
    try { await navigator.share(data); } catch { /* cancelado */ }
    return;
  }
  try {
    await navigator.clipboard.writeText(`${data.text}\n${it.link}`);
    toast("Enlace copiado");
  } catch {
    toast("No se pudo compartir");
  }
}

/** Alterna medios para que ninguno acapare la lista; la primera con foto va de destacada. */
function mixSources(items, withLead = true) {
  const buckets = new Map();
  for (const it of items) {
    if (!buckets.has(it.source)) buckets.set(it.source, []);
    buckets.get(it.source).push(it);
  }
  const queues = [...buckets.values()];
  const out = [];
  for (let round = 0; out.length < items.length; round++) {
    const batch = queues.map((q) => q[round]).filter(Boolean);
    batch.sort((a, b) => b.date.localeCompare(a.date));
    out.push(...batch);
  }
  if (withLead) {
    const leadIdx = out.findIndex((i) => i.image);
    if (leadIdx > 0) out.unshift(...out.splice(leadIdx, 1));
  }
  return out;
}

/* ---------- navegación ---------- */

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  switch (parts[0]) {
    case "s": return { name: "section", cat: parts[1] || "all" };
    case "guardadas": return { name: "saved" };
    case "medios": return { name: "sources" };
    case "medio": return { name: "source", source: parts[1] };
    case "etiquetas": return { name: "labels" };
    case "ajustes": return { name: "settings" };
    case "ocultas": return { name: "hidden" };
    case "yo": return { name: "me" };
    case "importante": return { name: "important" };
    case "nuevas": return { name: "fresh" };
    default: return { name: "home" };
  }
}

const routeKey = (r) => [r.name, r.cat, r.source].filter(Boolean).join("/");
const go = (hash) => { if (location.hash !== hash) location.hash = hash; else render(); };

window.addEventListener("hashchange", () => {
  const next = parseRoute();
  if (routeKey(next) !== routeKey(state.route)) state.filters = { source: "all", lean: "all", kind: "all" };
  state.route = next;
  // Ir a otra página cierra la búsqueda (si no, seguirías viendo los resultados)
  if (state.query || !els.search.hidden) {
    state.query = "";
    els.searchInput.value = "";
    els.search.hidden = true;
    els.btnSearch.setAttribute("aria-expanded", "false");
  }
  closeDialogs();
  render();
  window.scrollTo(0, 0);
});

const TAB_LABELS = {
  actualidad: "Actualidad", politica: "Política", internacional: "Mundo", economia: "Economía", deportes: "Deportes",
  tecnologia: "Tecnología", ia: "IA", ciberseguridad: "Ciber", brechas: "Brechas", vulnerabilidades: "CVE",
  leaks: "Leaks", moviles: "Móviles", videojuegos: "Juegos",
};

function tabs() {
  const cats = (state.settings.tabs || DEFAULT_SETTINGS.tabs).filter((c) => TAB_LABELS[c]).slice(0, 3);
  return [
    { id: "home", label: "Portada", hash: "#/", icon: ICONS.home },
    ...cats.map((c) => ({ id: c, label: TAB_LABELS[c], hash: `#/s/${c}`, icon: ICONS[c] || ICONS.seccion })),
    { id: "me", label: "Tú", hash: "#/yo", icon: ICONS.yo },
  ];
}

function activeTab() {
  const r = state.route;
  if (r.name === "home") return "home";
  if (["me", "saved", "hidden", "settings"].includes(r.name)) return "me";
  if (r.name !== "section") return null;
  const ids = tabs().map((t) => t.id);
  if (ids.includes(r.cat)) return r.cat;
  const parent = catById(r.cat).parent;
  return ids.includes(parent) ? parent : null;
}

function renderTabbar() {
  const active = activeTab();
  const n = Object.keys(saved).length;
  els.tabbar.replaceChildren(...tabs().map((t) =>
    el("a", { href: t.hash, class: "tab", "aria-current": t.id === active ? "page" : null },
      svg(t.icon),
      el("span", {}, t.label),
      t.id === "me" && n ? el("span", { class: "badge" }, n > 99 ? "99+" : String(n)) : null)));
}

const NAV_GROUPS = [
  { title: "Noticias", items: ["home", "actualidad", "politica", "internacional", "economia", "deportes"] },
  { title: "Tecnología", items: ["tecnologia", "ia", "ciberseguridad", "brechas", "vulnerabilidades", "leaks", "moviles", "videojuegos"] },
];

function renderDrawer() {
  const r = state.route;
  const current = r.name === "section" ? r.cat : r.name;
  els.drawerDate.textContent = state.day ? capitalize(fmtLong.format(fromKey(state.day))) : "";
  const item = (id, label, hash, opts = {}) => el("a", {
    href: hash, class: "drawer-item" + (opts.sub ? " sub" : ""), "aria-current": id === current ? "page" : null,
  }, opts.icon ? svg(opts.icon) : null, el("span", {}, label),
    opts.count != null ? el("span", { class: "count" }, String(opts.count)) : null);

  const groups = NAV_GROUPS.map((g) => el("section", {},
    el("h3", {}, g.title),
    ...g.items.map((id) => id === "home"
      ? [item("home", "Portada", "#/"), item("important", "Lo importante hoy", "#/importante")]
      : item(id, catName(id), `#/s/${id}`, { count: countIn(id), sub: catById(id).parent === "tecnologia" }))));

  const mine = el("section", {},
    el("h3", {}, "Tu periódico"),
    item("me", "Tu espacio", "#/yo", { icon: ICONS.yo }),
    item("saved", "Guardadas", "#/guardadas", { icon: ICONS.guardadas, count: Object.keys(saved).length }),
    el("button", { class: "drawer-item", onclick: openDaySheet },
      svg(ICONS.hemeroteca), el("span", {}, "Hemeroteca"), el("span", { class: "count" }, dayLabel(state.day || dayKey(new Date())))),
    item("sources", "Medios y fuentes", "#/medios", { icon: ICONS.medios }),
    item("labels", "Cómo leer las etiquetas", "#/etiquetas", { icon: ICONS.etiquetas }),
    item("settings", "Ajustes", "#/ajustes", { icon: ICONS.ajustes }),
    item("hidden", "Ocultas", "#/ocultas", { icon: ICONS.ocultas, count: hiddenItems().length }));

  els.drawerBody.replaceChildren(...groups, mine);
}

function openDrawer() {
  renderDrawer();
  els.drawer.showModal?.();
}

function closeDialogs() {
  for (const d of [els.drawer, els.sheet]) if (d.open) d.close();
}

for (const d of [els.drawer, els.sheet]) {
  d.addEventListener("click", (e) => {
    // Cerrar al tocar fuera del panel o en un botón de cierre
    if (e.target === d || e.target.closest("[data-close]")) d.close();
  });
}
els.drawerBody.addEventListener("click", (e) => { if (e.target.closest("a")) els.drawer.close(); });

/* ---------- hojas inferiores ---------- */

function openSheet(title, body, foot) {
  els.sheetTitle.textContent = title;
  els.sheetBody.replaceChildren(...body);
  els.sheetFoot.replaceChildren(...(foot || []));
  els.sheetFoot.hidden = !foot?.length;
  if (els.drawer.open) els.drawer.close();
  if (!els.sheet.open) els.sheet.showModal?.();
}

function openDaySheet() {
  const days = state.index?.days || [];
  openSheet("Hemeroteca", [
    el("p", { class: "sheet-note" }, `Se guardan las ediciones de los últimos ${days.length} días.`),
    el("div", { class: "day-list" }, ...days.map((d) =>
      el("button", {
        class: "day-item", "aria-pressed": String(d.date === state.day),
        onclick: () => { els.sheet.close(); if (d.date !== state.day) loadDay(d.date).then(() => window.scrollTo(0, 0)); },
      }, el("span", {}, dayLabel(d.date, true)), el("span", { class: "count" }, `${d.count} noticias`)))),
  ]);
}

function sectionBase() {
  const r = state.route;
  if (r.name === "source") return visibleItems().filter((i) => i.source === r.source);
  return visibleItems().filter((i) => inCat(i, r.cat || "all"));
}

function applyFilters(items) {
  const f = state.filters;
  if (f.source !== "all") items = items.filter((i) => i.source === f.source);
  if (f.lean !== "all") items = items.filter((i) => sourceById(i.source).lean === f.lean);
  if (f.kind === "info") items = items.filter((i) => !i.kind);
  if (f.kind === "opinion") items = items.filter((i) => i.kind === "opinion");
  return items;
}

const activeFilterCount = () => Object.values(state.filters).filter((v) => v !== "all").length;

function openFilterSheet() {
  const base = sectionBase();
  const f = { ...state.filters };
  const showLean = LEAN_CATS.has(state.route.cat) && base.some((i) => sourceById(i.source).lean);
  const hasOpinion = base.some((i) => i.kind === "opinion");

  const countFor = (draft) => {
    const keep = state.filters;
    state.filters = draft;
    const n = applyFilters(base).length;
    state.filters = keep;
    return n;
  };

  const group = (title, key, options) => el("fieldset", { class: "filter-group" },
    el("legend", {}, title),
    el("div", { class: "chips wrap" }, ...options.map(([id, label, extra]) =>
      el("button", {
        class: "chip", type: "button", "aria-pressed": String(f[key] === id),
        onclick: (e) => {
          f[key] = id;
          for (const b of e.currentTarget.parentElement.children) b.setAttribute("aria-pressed", String(b === e.currentTarget));
          apply.textContent = `Ver ${countFor(f)} noticias`;
        },
      }, extra || null, label))));

  const sourceCounts = new Map();
  for (const it of base) sourceCounts.set(it.source, (sourceCounts.get(it.source) || 0) + 1);
  const sources = (state.index?.sources || []).filter((s) => sourceCounts.has(s.id))
    .sort((a, b) => sourceCounts.get(b.id) - sourceCounts.get(a.id));
  const presentLeans = new Set(base.map((i) => sourceById(i.source).lean).filter(Boolean));

  const apply = el("button", {
    class: "btn wide", onclick: () => { state.filters = f; els.sheet.close(); render(); window.scrollTo(0, 0); },
  }, `Ver ${countFor(f)} noticias`);
  const reset = el("button", {
    class: "btn ghost", onclick: () => {
      state.filters = { source: "all", lean: "all", kind: "all" };
      els.sheet.close(); render();
    },
  }, "Quitar filtros");

  openSheet("Filtrar", [
    showLean ? group("Orientación del medio", "lean", [["all", "Todas"],
      ...LEANS.filter((l) => presentLeans.has(l.id)).map((l) => [l.id, l.name, leanSwatch(l.id)])]) : null,
    hasOpinion ? group("Tipo de contenido", "kind", [["all", "Todo"], ["info", "Solo información"], ["opinion", "Solo opinión"]]) : null,
    group("Medio", "source", [["all", "Todos"],
      ...sources.map((s) => [s.id, `${s.name} · ${sourceCounts.get(s.id)}`,
        el("span", { class: "dot", style: `--c:${s.color || "var(--ink-3)"}` })])]),
  ].filter(Boolean), [reset, apply]);
}

/* ---------- páginas ---------- */

function renderSkeleton() {
  els.page.replaceChildren(el("div", { class: "list" }, ...Array.from({ length: 6 }, () => el("div", { class: "skeleton" }))));
}

const emptyNode = (title, text) => el("div", { class: "empty" }, el("h2", {}, title), el("p", {}, text));

function editionBar() {
  const key = state.day || dayKey(new Date());
  const updated = state.index ? new Date(state.index.updated) : null;
  return el("div", { class: "edition-bar" },
    el("button", { class: "edition-date", onclick: openDaySheet, "aria-label": "Cambiar de día (hemeroteca)" },
      capitalize(fmtLong.format(fromKey(key))), svg(ICONS.down)),
    updated && key === dayKey(new Date())
      ? el("span", { class: "edition-updated" }, `Actualizado a las ${fmtTime.format(updated)}`)
      : null);
}

function pageHome() {
  const all = visibleItems();
  const used = new Set();
  const usedTokens = [];
  // Evita repetir en la portada la misma noticia contada por dos medios
  const similar = (tok) => usedTokens.some((u) => {
    let shared = 0;
    for (const w of tok) if (u.has(w)) shared++;
    return shared >= 3 && shared / Math.min(tok.size, u.size || 1) >= 0.5;
  });
  const take = (items, n) => {
    const out = [];
    for (const it of items) {
      if (out.length >= n) break;
      if (used.has(it.id)) continue;
      const tok = tokens(it.title);
      if (similar(tok)) continue;
      used.add(it.id);
      usedTokens.push(tok);
      out.push(it);
    }
    return out;
  };

  // Lo importante: las historias que más medios cuentan. Si aún no hay, lo último de actualidad.
  const top = topStories(6);
  for (const g of top) { used.add(g.rep.id); usedTokens.push(tokens(g.rep.title)); for (const m of g.others) used.add(m.id); }
  const general = mixSources(all.filter((i) => inCat(i, "actualidad") || inCat(i, "politica")));
  const lead = top.length ? [] : take(general.filter((i) => i.image && !i.kind), 1);
  const latest = top.length ? [] : take(general.filter((i) => !i.kind), 4);
  const important = top.length ? el("section", { class: "block important" },
    el("a", { class: "block-head", href: "#/importante" }, el("h2", {}, "Lo importante hoy"), svg(ICONS.chevron)),
    el("div", { class: "list" }, ...top.map((g, i) => storyGroupNode(g, { lead: i === 0 }))),
    el("a", { class: "block-more", href: "#/importante" }, "Ver todo lo importante")) : null;

  const mine = state.settings.forYou ? take(all.filter((i) => followMatch(i)), 4) : [];
  const forYou = mine.length ? el("section", { class: "block for-you" },
    el("a", { class: "block-head", href: "#/yo" }, el("h2", {}, "Para ti"), svg(ICONS.chevron)),
    el("div", { class: "list" }, ...mine.map((it) => storyNode(it, { compact: true })))) : null;

  const BLOCKS = (state.settings.homeBlocks || HOME_BLOCKS).filter((c) => catById(c).id);
  const blocks = BLOCKS.map((cat) => {
    const items = all.filter((i) => inCat(i, cat));
    const picks = take(mixSources(items, false), 3);
    if (!picks.length) return null;
    return el("section", { class: "block" },
      el("a", { class: "block-head", href: `#/s/${cat}` },
        el("h2", {}, catName(cat)), svg(ICONS.chevron)),
      el("div", { class: "list" }, ...picks.map((it) => storyNode(it, { compact: true }))),
      el("a", { class: "block-more", href: `#/s/${cat}` }, `Ver las ${items.length} noticias de ${catName(cat)}`));
  }).filter(Boolean);

  const opinion = take(mixSources(all.filter((i) => i.kind === "opinion"), false), 3);

  if (!all.length) return [editionBar(), emptyNode("Edición vacía", "No hay noticias para este día.")];

  const fresh = all.filter(isNew);
  return [
    el("div", { class: "masthead" },
      el("p", { class: "masthead-title" }, "Mi Periódico"), editionBar()),
    fresh.length ? el("a", { class: "news-banner", href: "#/nuevas" },
      el("span", { class: "new-dot" }),
      el("span", {}, el("strong", {}, `${fresh.length} ${fresh.length === 1 ? "noticia nueva" : "noticias nuevas"}`),
        ` desde tu última visita (${relTime(new Date(lastVisit.at).toISOString()).toLowerCase()})`),
      svg(ICONS.chevron)) : null,
    important,
    lead.length || latest.length ? el("div", { class: "list" },
      ...lead.map((it) => storyNode(it, { lead: true })),
      ...latest.map((it) => storyNode(it, { compact: true }))) : null,
    forYou,
    ...blocks,
    opinion.length ? el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Opinión")),
      el("div", { class: "list" }, ...opinion.map((it) => storyNode(it, { compact: true })))) : null,
    el("a", { class: "block-more all", href: "#/s/all" }, `Ver todas las noticias (${all.length})`),
  ];
}

function filterPills() {
  const f = state.filters;
  const pill = (label, key) => el("button", {
    class: "pill", onclick: () => { state.filters[key] = "all"; render(); },
    "aria-label": `Quitar filtro ${label}`,
  }, label, svg(ICONS.close));
  const pills = [
    f.lean !== "all" ? pill(leanName(f.lean), "lean") : null,
    f.kind !== "all" ? pill(f.kind === "info" ? "Solo información" : "Solo opinión", "kind") : null,
    f.source !== "all" ? pill(sourceById(f.source).name, "source") : null,
  ].filter(Boolean);
  return pills.length ? el("div", { class: "pills" }, ...pills) : null;
}

function subnav(cat) {
  // Subsecciones: dentro de Tecnología (o de una de sus hijas) mostramos todas sus hermanas
  const parent = childrenOf(cat).length ? cat : catById(cat).parent;
  if (!parent) return null;
  const kids = childrenOf(parent).filter((c) => countIn(c.id));
  if (!kids.length) return null;
  const chip = (id, label) => el("a", {
    class: "chip", href: `#/s/${id}`, "aria-current": id === cat ? "page" : null,
  }, label);
  const nav = el("nav", { class: "chips subnav", "aria-label": `Apartados de ${catName(parent)}` },
    chip(parent, "Todo"), ...kids.map((c) => chip(c.id, c.name)));
  requestAnimationFrame(() => nav.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "center" }));
  return nav;
}

function listPage(title, base, { lead = true, intro = null, sub = null, filters = true } = {}) {
  const items = applyFilters(base);
  state.list = activeFilterCount() || !lead ? items : mixSources(items);
  state.lead = lead && !activeFilterCount();
  const n = activeFilterCount();
  const head = el("div", { class: "section-head" },
    el("div", { class: "section-title-row" },
      el("h2", { class: "section-title" }, title),
      filters && base.length ? el("button", {
        class: "filter-btn" + (n ? " on" : ""), onclick: openFilterSheet,
      }, svg(ICONS.filtro), n ? `Filtros · ${n}` : "Filtrar") : null),
    editionBar());
  return [head, sub, intro, filterPills(),
    el("div", { class: "list", id: "list" }),
    !items.length ? emptyNode("No hay noticias", n ? "Prueba a quitar algún filtro." : "No hay noticias de esta sección en este día.") : null];
}

function pageSection() {
  const cat = state.route.cat;
  return listPage(catName(cat), sectionBase(), { sub: subnav(cat) });
}

function pageSource() {
  const src = sourceById(state.route.source);
  const intro = el("p", { class: "section-intro row" },
    src.lean ? el("span", { class: "intro-lean" }, leanBar(src), leanName(src.lean) +
      (src.lean_basis === "estimacion" ? " (estimación)" : " (según estudios)")) : null,
    TYPE_TAGS[src.type] ? el("span", { class: "tag " + src.type }, TYPE_TAGS[src.type]) : null,
    src.lang && src.lang !== "es" ? el("span", { class: "lang" }, src.lang) : null,
    src.country ? el("span", { class: "country" }, src.country) : null,
    followButton(src));
  return listPage(src.name, sectionBase(), { intro });
}

function followButton(src) {
  const on = profile.sources.includes(src.id);
  return el("button", {
    class: "btn small" + (on ? "" : " ghost"), "aria-pressed": String(on),
    onclick: () => {
      profile.sources = on ? profile.sources.filter((x) => x !== src.id) : [...profile.sources, src.id];
      saveProfile();
      toast(on ? `Ya no sigues ${src.name}` : `Sigues ${src.name}: sus noticias saldrán en «Para ti»`);
      render();
    },
  }, svg(ICONS.estrella), on ? "Siguiendo" : "Seguir");
}

/* ---------- tu espacio ---------- */

function greeting() {
  const h = new Date().getHours();
  const hi = h < 6 ? "Buenas noches" : h < 14 ? "Buenos días" : h < 21 ? "Buenas tardes" : "Buenas noches";
  return profile.name ? `${hi}, ${profile.name}` : hi;
}

function topCounts(list, key, n = 5) {
  const c = new Map();
  for (const x of list) for (const k of [].concat(key(x))) if (k) c.set(k, (c.get(k) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

function pageMe() {
  const items = visibleItems().filter((i) => followMatch(i));
  state.list = items;
  state.lead = false;
  const nSaved = Object.keys(saved).length;
  const nHidden = Object.keys(muted.dismissed).length;
  const unfollow = (label, run) => el("button", { class: "pill", onclick: () => { run(); saveProfile(); render(); },
    "aria-label": `Dejar de seguir ${label}` }, label, svg(ICONS.close));
  const input = el("input", { type: "text", class: "text-input", placeholder: "Ej.: Fortinet, Nintendo, Ayuso…",
    "aria-label": "Tema que quieres seguir", maxlength: "40", enterkeyhint: "done" });
  const addTerm = (e) => {
    e.preventDefault();
    const t = input.value.trim();
    if (t.length < 2) return;
    if (!profile.terms.some((x) => normalize(x) === normalize(t))) profile.terms = [...profile.terms, t];
    saveProfile();
    render();
  };
  const cats = topCounts(liked, (x) => (x.cats || []).filter((c) => !catById(c).parent || c === "ciberseguridad"));
  const srcs = topCounts(liked, (x) => x.source);
  const stat = (n, label, href) => el(href ? "a" : "div", { class: "stat", href }, el("strong", {}, String(n)), el("span", {}, label));

  return [
    el("div", { class: "section-head" },
      el("h2", { class: "section-title" }, greeting()),
      el("p", { class: "section-intro" }, "Tu espacio: lo que sigues, lo que guardas y cómo lees. Todo se queda en este móvil.")),
    el("div", { class: "stats" },
      stat(read.size, "leídas"),
      stat(nSaved, "guardadas", "#/guardadas"),
      stat(nHidden, "descartadas", "#/ocultas"),
      stat(profile.terms.length + profile.sources.length, "siguiendo")),

    el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Temas que sigues")),
      el("p", { class: "section-intro" }, "Personas, empresas, productos o palabras. Las noticias y CVE que los mencionen " +
        "salen en «Para ti», arriba en la portada, y llevan la etiqueta «Sigues»."),
      el("form", { class: "add-row", onsubmit: addTerm }, input, el("button", { class: "btn", type: "submit" }, "Seguir")),
      profile.terms.length ? el("div", { class: "pills" }, ...profile.terms.map((t) =>
        unfollow(t, () => { profile.terms = profile.terms.filter((x) => x !== t); }))) : null),

    el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Medios que sigues")),
      profile.sources.length
        ? el("div", { class: "pills" }, ...profile.sources.map((id) =>
          unfollow(sourceById(id).name || id, () => { profile.sources = profile.sources.filter((x) => x !== id); })))
        : el("p", { class: "section-intro" }, "Ninguno. Entra en un medio desde ", el("a", { href: "#/medios" }, "Medios"),
          " y pulsa «Seguir».")),

    cats.length || srcs.length ? el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Lo que más lees")),
      el("div", { class: "reading" },
        el("ul", {}, ...cats.map(([c, n]) => el("li", {}, el("a", { href: `#/s/${c}` }, catName(c)), el("span", {}, String(n))))),
        el("ul", {}, ...srcs.map(([id, n]) => el("li", {}, el("a", { href: `#/medio/${encodeURIComponent(id)}` }, sourceById(id).name || id), el("span", {}, String(n))))))) : null,

    el("section", { class: "settings" },
      el("a", { class: "setting link", href: "#/guardadas" }, el("span", {}, `Guardadas (${nSaved})`), svg(ICONS.chevron)),
      el("a", { class: "setting link", href: "#/ocultas" }, el("span", {}, "Ocultas y filtro automático", el("small", {}, filterStatus())), svg(ICONS.chevron)),
      el("a", { class: "setting link", href: "#/ajustes" }, el("span", {}, "Ajustes de la app"), svg(ICONS.chevron))),

    el("div", { class: "block-head", style: "margin-top:8px" }, el("h2", {}, `Para ti · ${items.length}`)),
    el("div", { class: "list", id: "list" }),
    !items.length ? emptyNode("Nada todavía", profile.terms.length || profile.sources.length
      ? "Hoy no hay noticias de lo que sigues."
      : "Sigue un tema o un medio para ver aquí sus noticias.") : null,
  ];
}

function pageSaved() {
  const items = Object.values(saved).sort((a, b) => (b.savedAt || "").localeCompare(a.savedAt || ""));
  state.list = items;
  state.lead = false;
  return [
    el("div", { class: "section-head" }, el("h2", { class: "section-title" }, "Guardadas")),
    el("div", { class: "list", id: "list" }),
    !items.length ? emptyNode("Nada guardado todavía", "Pulsa el marcador de una noticia para leerla más tarde.") : null,
  ];
}

/* Hemeroteca para el buscador: los días anteriores se descargan solo si los pides */
const ARCHIVE_DAYS = 7;
const archive = { days: new Map(), loading: false };
async function loadArchive() {
  if (archive.loading) return;
  archive.loading = true;
  render();
  const keys = (state.index?.days || []).map((d) => d.date).filter((d) => d !== state.day).slice(0, ARCHIVE_DAYS);
  await Promise.all(keys.filter((k) => !archive.days.has(k)).map((k) =>
    getJSON(`data/${k}.json`).then((e) => archive.days.set(k, e.items || [])).catch(() => archive.days.set(k, []))));
  archive.loading = false;
  render();
}

function pageSearch() {
  const words = normalize(state.query).split(/\s+/).filter(Boolean);
  const match = (i) => words.every((w) => normalize(`${i.title} ${i.summary} ${sourceById(i.source).name}`).includes(w));
  const items = visibleItems().filter(match);
  const seen = new Set(items.map((i) => i.id));
  const older = [];
  for (const list of archive.days.values()) {
    for (const i of list) if (!seen.has(i.id) && langOk(i) && !hiddenReason(i) && match(i)) { seen.add(i.id); older.push(i); }
  }
  older.sort((a, b) => b.date.localeCompare(a.date));
  state.list = [...items, ...older];
  state.lead = false;
  const more = archive.days.size
    ? el("p", { class: "section-intro" }, `Y ${older.length} en los ${archive.days.size} días anteriores.`)
    : el("button", { class: "btn ghost", onclick: loadArchive, disabled: archive.loading },
      archive.loading ? "Buscando…" : `Buscar también en los ${ARCHIVE_DAYS} días anteriores`);
  return [
    el("div", { class: "section-head" },
      el("h2", { class: "section-title" }, "Buscar"),
      el("p", { class: "section-intro" },
        `${items.length} noticias con «${state.query}» en la edición de ${dayLabel(state.day).toLowerCase()}.`),
      more),
    el("div", { class: "list", id: "list" }),
    !state.list.length ? emptyNode("Sin resultados", archive.days.size
      ? `No hay noticias con «${state.query}» en estos días.`
      : `No hay noticias con «${state.query}» en esta edición.`) : null,
  ];
}

const SOURCE_GROUPS = [
  { title: "Periódicos y agencias", cats: ["actualidad", "politica", "internacional", "economia", "deportes"], local: true },
  { title: "Prensa de otros países", cats: ["actualidad", "politica", "internacional", "economia", "deportes"] },
  { title: "Tecnología", cats: ["tecnologia", "ia", "moviles"] },
  { title: "Ciberseguridad y data breaches", cats: ["ciberseguridad", "brechas", "leaks"] },
  { title: "Vulnerabilidades (CVE)", cats: ["vulnerabilidades"] },
  { title: "Videojuegos", cats: ["videojuegos"] },
];

function pageSources() {
  const sources = state.index?.sources || [];
  const counts = new Map();
  for (const it of state.edition?.items || []) counts.set(it.source, (counts.get(it.source) || 0) + 1);
  const placed = new Set();
  const groups = SOURCE_GROUPS.map((g) => {
    const list = sources.filter((s) => !placed.has(s.id) && !(g.local && s.country) &&
      (s.category || []).some((c) => g.cats.includes(c)));
    list.forEach((s) => placed.add(s.id));
    list.sort((a, b) => ((leanPos(a.lean) + 1 || 9) - (leanPos(b.lean) + 1 || 9)) || a.name.localeCompare(b.name));
    if (!list.length) return null;
    return el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, g.title)),
      el("ul", { class: "source-list" }, ...list.map((s) => {
        const n = counts.get(s.id) || 0;
        return el("li", {}, el("a", { href: `#/medio/${encodeURIComponent(s.id)}` },
          el("span", { class: "dot", style: `--c:${s.color || "var(--ink-3)"}` }),
          el("span", { class: "source-name" }, s.name,
            el("small", {}, s.country ? s.country + " · " : "", n ? `${n} noticias en esta edición` : "Sin noticias en esta edición",
              s.ok === false ? " · no respondió en la última actualización" : "")),
          s.lang && s.lang !== "es" ? el("span", { class: "lang" }, s.lang) : null,
          s.lean ? leanBar(s) : TYPE_TAGS[s.type] ? el("span", { class: "tag " + s.type }, TYPE_TAGS[s.type]) : null,
          svg(ICONS.chevron)));
      })));
  }).filter(Boolean);
  return [
    el("div", { class: "section-head" },
      el("h2", { class: "section-title" }, "Medios y fuentes"),
      el("p", { class: "section-intro" }, `${sources.length} fuentes. La barrita indica la orientación aproximada del medio. `,
        el("a", { href: "#/etiquetas" }, "Cómo se ha calculado"))),
    ...groups,
  ];
}

function pageLabels() {
  const sources = (state.index?.sources || []).filter((s) => s.lean || s.type === "publico" || s.type === "propaganda");
  sources.sort((a, b) => ((leanPos(a.lean) + 1 || 9) - (leanPos(b.lean) + 1 || 9)) || a.name.localeCompare(b.name));
  return [
    el("div", { class: "section-head" }, el("h2", { class: "section-title" }, "Cómo leer las etiquetas")),
    el("div", { class: "prose" },
      el("h3", {}, "Orientación del medio"),
      el("p", {}, "La barrita junto al nombre del medio indica su orientación política aproximada, de izquierda a derecha. ",
        "Es una orientación ", el("strong", {}, "del medio en conjunto"), ", no de cada noticia: un diario de cualquier línea ",
        "publica información rigurosa, y la línea editorial se nota sobre todo en qué temas destaca, cómo titula y en sus artículos de opinión."),
      el("p", {}, "Se basa en estudios sobre la ideología de la audiencia de cada medio (",
        el("a", { href: "https://www.esade.edu/ecpol/es/publicaciones/polarizacion-medios-espana/", target: "_blank", rel: "noopener" },
          "EsadeEcPol, con datos del Digital News Report"), " y ",
        el("a", { href: "https://www.pewresearch.org/global/fact-sheet/news-media-and-political-attitudes-in-spain/", target: "_blank", rel: "noopener" },
          "Pew Research"),
        "). Donde no hay datos de estudio se usa la línea editorial conocida, y se marca como ", el("em", {}, "estimación"), "."),
      el("ul", { class: "lean-list" }, ...sources.map((s) =>
        el("li", {},
          el("span", { class: "lean-name" }, s.name,
            el("small", { class: "lean-label" },
              s.lean ? leanName(s.lean) + (s.lean_basis === "estimacion" ? " · estimación" : " · según estudios") : "")),
          s.lean ? leanBar(s) : el("span", { class: "tag " + s.type }, TYPE_TAGS[s.type])))),

      el("h3", {}, "Tipo de contenido"),
      el("dl", { class: "kinds" },
        el("dt", {}, el("span", { class: "tag opinion" }, "Opinión")),
        el("dd", {}, "Columnas, editoriales y tribunas: expresan el punto de vista del autor o del periódico, no son información."),
        el("dt", {}, el("span", { class: "tag patrocinado" }, "Patrocinado")),
        el("dd", {}, "Contenido pagado por una empresa o institución, publicado con aspecto de noticia. Puedes ocultarlo en Ajustes."),
        el("dt", {}, el("span", { class: "tag propaganda" }, "Propaganda")),
        el("dd", {}, "Medios controlados por un Estado sin prensa libre o por un partido político. Ninguna de tus fuentes actuales lo es."),
        el("dt", {}, el("span", { class: "tag publico" }, "Medio público")),
        el("dd", {}, "Radiotelevisiones públicas (RTVE, BBC). Su dirección depende de las instituciones y la percepción de su línea ",
          "cambia según quién gobierne, así que no se les asigna una posición.")),

      el("h3", {}, "Cómo lo cuentan otros"),
      el("p", {}, "En las noticias políticas, la app busca la misma noticia en otros medios para que puedas comparar enfoques, ",
        "empezando por los de otra línea. Se emparejan por las palabras del titular, así que puede fallar alguna vez.")),
  ];
}

const BACKUP_KEYS = ["settings", "profile", "saved", "muted", "liked", "read"];

function exportBackup() {
  const data = { app: "mi-periodico", version: 1, date: new Date().toISOString() };
  for (const k of BACKUP_KEYS) data[k] = store.get(k, null);
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `mi-periodico-${dayKey(new Date())}.json` });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  toast("Copia descargada");
}

function importBackup(file) {
  if (!file) return;
  file.text().then((text) => {
    const data = JSON.parse(text);
    if (data.app !== "mi-periodico") throw new Error("no es una copia de esta app");
    for (const k of BACKUP_KEYS) if (data[k] != null) store.set(k, data[k]);
    toast("Copia restaurada");
    setTimeout(() => location.reload(), 800);
  }).catch((e) => toast("No se pudo leer la copia: " + e.message));
}

function pageSettings() {
  const s = state.settings;
  const setSetting = (key, value) => {
    state.settings = { ...state.settings, [key]: value };
    store.set("settings", state.settings);
    applySettings();
    render();
  };
  const toggle = (key, label, hint) => el("label", { class: "setting" },
    el("span", {}, label, hint ? el("small", {}, hint) : null),
    el("input", { type: "checkbox", class: "switch", checked: s[key] !== false, onchange: (e) => setSetting(key, e.target.checked) }));
  const segmented = (key, label, options, hint) => el("div", { class: "setting column" },
    el("span", {}, label, hint ? el("small", {}, hint) : null),
    el("div", { class: "segmented", role: "group", "aria-label": label }, ...options.map(([v, text]) =>
      el("button", { "aria-pressed": String(s[key] === v), onclick: () => setSetting(key, v) }, text))));
  const sizes = [[0.92, "Pequeña"], [1, "Normal"], [1.12, "Grande"], [1.25, "Muy grande"]];
  const updated = state.index ? new Date(state.index.updated) : null;
  const failed = (state.index?.sources || []).filter((x) => x.ok === false).map((x) => x.name);

  // Portada: qué secciones y en qué orden
  const blocks = s.homeBlocks || HOME_BLOCKS;
  const allBlocks = [...blocks, ...HOME_BLOCKS.concat(Object.keys(TAB_LABELS)).filter((c, i, a) => a.indexOf(c) === i && !blocks.includes(c))];
  const move = (c, d) => {
    const list = [...blocks]; const i = list.indexOf(c); const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    setSetting("homeBlocks", list);
  };
  const blockRow = (c) => {
    const on = blocks.includes(c);
    return el("li", { class: "order-row" + (on ? "" : " off") },
      el("label", {}, el("input", { type: "checkbox", checked: on,
        onchange: (e) => setSetting("homeBlocks", e.target.checked ? [...blocks, c] : blocks.filter((x) => x !== c)) }),
        el("span", {}, catName(c))),
      on ? el("button", { class: "icon-btn small", "aria-label": `Subir ${catName(c)}`, onclick: () => move(c, -1) }, svg(ICONS.up)) : null,
      on ? el("button", { class: "icon-btn small", "aria-label": `Bajar ${catName(c)}`, onclick: () => move(c, 1) }, svg(ICONS.down)) : null);
  };

  // Barra inferior: las tres secciones del medio
  const tabSel = (n) => el("select", { class: "select", "aria-label": `Pestaña ${n + 2}`,
    onchange: (e) => { const t = [...(s.tabs || DEFAULT_SETTINGS.tabs)]; t[n] = e.target.value; setSetting("tabs", t); } },
    ...Object.entries(TAB_LABELS).map(([id, label]) =>
      el("option", { value: id, selected: (s.tabs || DEFAULT_SETTINGS.tabs)[n] === id }, `${label}`)));

  const nameInput = el("input", { type: "text", class: "text-input", value: profile.name, maxlength: "30",
    placeholder: "Tu nombre (opcional)", "aria-label": "Tu nombre",
    onchange: (e) => { profile.name = e.target.value.trim(); saveProfile(); toast("Guardado"); } });
  const fileInput = el("input", { type: "file", accept: "application/json,.json", hidden: true,
    onchange: (e) => importBackup(e.target.files[0]) });

  return [
    el("div", { class: "section-head" }, el("h2", { class: "section-title" }, "Ajustes")),
    el("section", { class: "settings" },
      el("h3", {}, "Tu perfil"),
      el("div", { class: "setting column" }, el("span", {}, "Cómo te saludamos en tu espacio"), nameInput),
      el("a", { class: "setting link", href: "#/yo" }, el("span", {}, "Temas y medios que sigues",
        el("small", {}, `${profile.terms.length} temas · ${profile.sources.length} medios`)), svg(ICONS.chevron)),

      el("h3", {}, "Apariencia"),
      segmented("theme", "Tema", [["auto", "Automático"], ["light", "Claro"], ["dark", "Oscuro"]]),
      segmented("zoom", "Tamaño de la letra", sizes),
      toggle("images", "Mostrar imágenes", "Desactívalo para gastar menos datos."),

      el("h3", {}, "Portada"),
      toggle("forYou", "Bloque «Para ti»", "Las noticias de los temas y medios que sigues, arriba del todo."),
      el("div", { class: "setting column" },
        el("span", {}, "Secciones de la portada", el("small", {}, "Marca las que quieres ver y ordénalas con las flechas.")),
        el("ul", { class: "order-list" }, ...allBlocks.map(blockRow))),

      el("h3", {}, "Barra inferior"),
      el("div", { class: "setting column" },
        el("span", {}, "Pestañas entre «Portada» y «Tú»"),
        el("div", { class: "tab-selects" }, tabSel(0), tabSel(1), tabSel(2))),

      el("h3", {}, "Contenido"),
      toggle("pickSource", "Elegir medio al abrir una noticia",
        "Si varios medios cuentan la misma noticia, al tocar el titular eliges en cuál leerla. Desactívalo para abrirla directamente."),
      toggle("english", "Mostrar noticias en inglés", "Fuentes técnicas, de ciberseguridad, CVE y prensa internacional en inglés."),
      toggle("hideAds", "Ocultar publicidad, ofertas y noticias poco relevantes",
        "Contenido patrocinado, chollos, guías de compra y loterías. Siguen disponibles en «Ocultas», en el menú."),
      segmented("autoFilter", "Filtro automático", FILTER_LEVELS.map(([v, l]) => [v, l]), filterStatus()),

      el("h3", {}, "Tus datos"),
      el("div", { class: "setting column" },
        el("span", {}, "Copia de seguridad",
          el("small", {}, "Ajustes, lo que sigues, guardadas, descartadas y lo que ha aprendido el filtro. Úsala para pasarlo a otro móvil.")),
        el("div", { class: "btn-row" },
          el("button", { class: "btn", onclick: exportBackup }, "Exportar"),
          el("button", { class: "btn ghost", onclick: () => fileInput.click() }, "Importar"), fileInput)),
      el("div", { class: "setting column" },
        el("span", {}, "Borrar todo", el("small", {}, "Deja la app como recién instalada en este móvil.")),
        el("button", { class: "btn ghost danger", onclick: () => {
          if (!confirm("¿Borrar ajustes, guardadas, lo que sigues y lo aprendido por el filtro?")) return;
          for (const k of BACKUP_KEYS) { try { localStorage.removeItem(k); } catch { /* nada */ } }
          location.reload();
        } }, "Borrar mis datos")),

      el("h3", {}, "Actualización"),
      el("div", { class: "setting column" },
        el("span", {}, updated
          ? `Última actualización: ${dayLabel(dayKey(updated)).toLowerCase()} a las ${fmtTime.format(updated)}`
          : "Sin datos todavía",
          el("small", {}, "Las noticias se descargan solas tres veces al día (hacia las 7:00, 14:00 y 21:00)."),
          failed.length ? el("small", {}, `No respondieron en la última actualización: ${failed.join(", ")}.`) : null),
        el("button", { class: "btn", onclick: refresh }, svg(ICONS.refresh), "Comprobar ahora")),

      el("h3", {}, "Sobre la app"),
      el("div", { class: "setting column" },
        el("span", {}, "Instalar en el móvil",
          el("small", {}, "Android: menú ⋮ → «Añadir a pantalla de inicio». iPhone: Compartir → «Añadir a pantalla de inicio»."))),
      el("a", { class: "setting link", href: "#/medios" }, el("span", {}, "Medios y fuentes"), svg(ICONS.chevron)),
      el("a", { class: "setting link", href: "#/etiquetas" }, el("span", {}, "Cómo leer las etiquetas"), svg(ICONS.chevron))),
  ];
}

function filterStatus() {
  const n = Object.keys(muted.dismissed).length;
  const p = liked.length + Object.keys(saved).length;
  if (n < MIN_EXAMPLES || p < MIN_EXAMPLES) {
    return `Aprende de lo que marcas con «No me interesa» (llevas ${n}) y de lo que abres o guardas (llevas ${p}). ` +
      `Empieza a funcionar con ${MIN_EXAMPLES} de cada.`;
  }
  return `Entrenado con ${n} noticias que no te interesan y ${p} que sí. Lo que oculte aparece en «Ocultas», ` +
    "y si rescatas alguna, aprende de ello.";
}

function pageHidden() {
  const items = hiddenItems();
  state.list = [];
  const unmute = (label, run) => el("button", { class: "pill", onclick: () => { run(); saveMuted(); render(); },
    "aria-label": `Dejar de ocultar ${label}` }, label, svg(ICONS.close));
  const learned = muted.terms.length || muted.sources.length;
  const past = Object.values(muted.dismissed).filter((d) => !(state.edition?.items || []).some((i) => i.id === d.id));

  const byReason = new Map();
  for (const it of items) {
    const r = hiddenReason(it).replace(/:.*/, "");
    if (!byReason.has(r)) byReason.set(r, []);
    byReason.get(r).push(it);
  }

  return [
    el("div", { class: "section-head" },
      el("h2", { class: "section-title" }, "Ocultas"),
      el("p", { class: "section-intro" },
        "Lo que la app no te muestra: publicidad y ofertas (si lo tienes activado en ",
        el("a", { href: "#/ajustes" }, "Ajustes"), ") y lo que marcaste con «No me interesa». Puedes recuperar cualquier cosa.")),
    el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Filtro automático")),
      el("p", { class: "section-intro" }, state.settings.autoFilter ? filterStatus() : "Desactivado en ",
        state.settings.autoFilter ? null : el("a", { href: "#/ajustes" }, "Ajustes")),
      junkSignals().length ? el("p", { class: "section-intro" }, "Lo que más asocia con lo que no te interesa: ",
        el("strong", {}, junkSignals().join(", ")), ".") : null),
    el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, "Lo que has silenciado")),
      learned ? el("div", { class: "pills" },
        ...muted.terms.map((t) => unmute(`Tema: ${termLabel(t)}`, () => { muted.terms = muted.terms.filter((x) => x !== t); })),
        ...muted.sources.map((s) => unmute(`Medio: ${sourceById(s).name}`, () => { muted.sources = muted.sources.filter((x) => x !== s); })))
        : el("p", { class: "section-intro" }, "Nada todavía. Pulsa el ojo tachado de una noticia para ver menos como ella."),
      past.length ? el("p", { class: "section-intro" }, `Además, ${past.length} noticias de días anteriores marcadas como «No me interesa» siguen ayudando a ocultar las parecidas.`) : null,
      learned || past.length ? el("button", {
        class: "btn ghost", style: "margin-top:12px",
        onclick: () => {
          if (!confirm("¿Olvidar todo lo que has ocultado y silenciado?")) return;
          muted = { dismissed: {}, terms: [], sources: [], allow: [], labels: {} };
          liked = [];
          store.set("liked", liked);
          saveMuted(); render();
        },
      }, "Olvidar todo") : null),
    ...[...byReason.entries()].map(([reason, list]) => el("section", { class: "block" },
      el("div", { class: "block-head" }, el("h2", {}, `${reason} · ${list.length}`)),
      el("div", { class: "list" }, ...list.map((it) => storyNode(it, { compact: true, hidden: true }))))),
    !items.length ? emptyNode("No hay nada oculto", "En esta edición no se ha ocultado ninguna noticia.") : null,
  ];
}

const TITLES = { home: "Mi Periódico", saved: "Guardadas", sources: "Medios", labels: "Etiquetas", settings: "Ajustes", hidden: "Ocultas", me: "Tu espacio", important: "Lo importante", fresh: "Nuevas" };

function render() {
  const r = state.route;
  renderTabbar();
  if (els.drawer.open) renderDrawer();

  state.list = [];
  state.shown = 0;
  let nodes;
  if (state.query) nodes = pageSearch();
  else if (r.name === "section") nodes = pageSection();
  else if (r.name === "source") nodes = pageSource();
  else if (r.name === "saved") nodes = pageSaved();
  else if (r.name === "sources") nodes = pageSources();
  else if (r.name === "labels") nodes = pageLabels();
  else if (r.name === "settings") nodes = pageSettings();
  else if (r.name === "hidden") nodes = pageHidden();
  else if (r.name === "me") nodes = pageMe();
  else if (r.name === "important") nodes = pageImportant();
  else if (r.name === "fresh") nodes = listPage("Nuevas desde tu última visita", visibleItems().filter(isNew), {
    intro: el("p", { class: "section-intro" }, "Las noticias que han llegado desde la última vez que abriste la app y aún no has leído."),
  });
  else nodes = pageHome();

  els.appbarTitle.textContent = state.query ? "Buscar"
    : r.name === "section" ? catName(r.cat)
    : r.name === "source" ? sourceById(r.source).name
    : TITLES[r.name];
  document.title = r.name === "home" && !state.query ? "Mi Periódico" : `${els.appbarTitle.textContent} · Mi Periódico`;

  els.page.className = `page-${state.query ? "search" : r.name}`;
  els.page.replaceChildren(...nodes.filter(Boolean));
  watchMasthead();
  more();
}

/* En la portada, el nombre de la barra superior solo aparece al dejar atrás la cabecera grande */
const mastheadObserver = new IntersectionObserver(([entry]) => {
  document.body.classList.toggle("masthead-visible", entry.isIntersecting);
}, { rootMargin: "-56px 0px 0px 0px" });

function watchMasthead() {
  mastheadObserver.disconnect();
  const title = els.page.querySelector(".masthead-title, .section-title");
  if (title) mastheadObserver.observe(title);
  else document.body.classList.remove("masthead-visible");
}

function more() {
  const list = document.getElementById("list");
  if (!list || state.shown >= state.list.length) return;
  const next = state.list.slice(state.shown, state.shown + PAGE);
  list.append(...next.map((it, i) => storyNode(it, {
    lead: state.lead && state.shown === 0 && i === 0 && Boolean(it.image),
  })));
  state.shown += next.length;
}

/* ---------- guardadas ---------- */

function toggleSave(it, btn) {
  if (saved[it.id]) {
    delete saved[it.id];
    toast("Quitada de guardadas");
  } else {
    saved[it.id] = { ...it, savedAt: new Date().toISOString() };
    toast("Guardada para leer luego");
  }
  store.set("saved", saved);
  modelCache = null;
  const on = Boolean(saved[it.id]);
  btn.setAttribute("aria-pressed", String(on));
  btn.setAttribute("aria-label", on ? "Quitar de guardadas" : "Guardar noticia");
  renderTabbar();
  if (state.route.name === "saved" && !on) btn.closest(".story")?.remove();
}

/* ---------- avisos ---------- */

let toastTimer;
function toast(text, action) {
  clearTimeout(toastTimer);
  els.toastText.textContent = text;
  els.toastAction.hidden = !action;
  if (action) {
    els.toastAction.textContent = action.label;
    els.toastAction.onclick = () => { els.toast.hidden = true; action.run(); };
  }
  els.toast.hidden = false;
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, action ? 8000 : 2200);
}

/* ---------- actualizaciones ---------- */

async function checkForUpdates(manual = false) {
  if (!manual && Date.now() - state.lastCheck < 10 * 60 * 1000) return;
  const before = state.index?.updated;
  try {
    await loadIndex();
  } catch {
    if (manual) toast("Sin conexión. Mostrando la última edición guardada.");
    return;
  }
  const newest = state.index.days[0]?.date;
  if (state.index.updated !== before && newest) {
    toast("Hay noticias nuevas", { label: "Ver", run: () => loadDay(newest).then(() => window.scrollTo(0, 0)) });
  } else if (manual) {
    toast("Ya estás al día");
  }
}

/** Descarga lo último y, si hay edición nueva, la abre directamente. */
async function refresh() {
  const before = state.index?.updated;
  try {
    await loadIndex();
  } catch {
    toast("Sin conexión. Mostrando la última edición guardada.");
    return;
  }
  const newest = state.index.days[0]?.date;
  if (newest && (state.index.updated !== before || state.day !== newest)) {
    rememberVisit();
    await loadDay(newest);
    toast("Noticias actualizadas");
  } else {
    toast("Ya estás al día");
  }
}

/* En la app instalada no existe el «deslizar para recargar» del navegador: lo ponemos nosotros */
function setupPullToRefresh() {
  const bar = el("div", { class: "ptr", "aria-hidden": "true" }, svg(ICONS.refresh));
  document.body.append(bar);
  let y0 = null, dy = 0;
  const THRESHOLD = 80;
  window.addEventListener("touchstart", (e) => {
    y0 = window.scrollY <= 0 && !document.querySelector("dialog[open]") ? e.touches[0].clientY : null;
    dy = 0;
  }, { passive: true });
  window.addEventListener("touchmove", (e) => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    bar.style.transform = `translate(-50%, ${Math.min(dy, 120) * 0.6}px) rotate(${dy * 2}deg)`;
    bar.classList.toggle("ready", dy > THRESHOLD);
    bar.classList.toggle("on", dy > 10);
  }, { passive: true });
  window.addEventListener("touchend", async () => {
    if (y0 == null) return;
    const go = dy > THRESHOLD;
    y0 = null;
    bar.style.transform = "";
    bar.classList.remove("ready", "on");
    if (go) {
      bar.classList.add("spin");
      await refresh();
      bar.classList.remove("spin");
    }
  });
}

/* ---------- ajustes ---------- */

const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applySettings() {
  const root = document.documentElement;
  root.style.setProperty("--zoom", String(state.settings.zoom));
  const theme = state.settings.theme === "auto" ? (darkQuery.matches ? "dark" : "light") : state.settings.theme;
  root.dataset.theme = theme;
  document.getElementById("theme-color")?.setAttribute("content", theme === "dark" ? "#151412" : "#f6f3ec");
  root.classList.toggle("no-images", !state.settings.images);
}
darkQuery.addEventListener?.("change", () => { if (state.settings.theme === "auto") applySettings(); });

/* ---------- instalación como app ---------- */

let deferredPrompt = null;
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;

function setupInstall() {
  if (standalone || store.get("installDismissed", false)) return;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    els.installBtn.hidden = false;
    els.install.hidden = false;
  });

  if (isIOS) {
    els.installText.textContent = "Para tenerla como app: pulsa Compartir y luego «Añadir a pantalla de inicio».";
    els.install.hidden = false;
  }

  els.installBtn.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    els.install.hidden = true;
  });
  els.installClose.addEventListener("click", () => {
    els.install.hidden = true;
    store.set("installDismissed", true);
  });
  window.addEventListener("appinstalled", () => { els.install.hidden = true; });
}

/* ---------- eventos ---------- */

els.btnMenu.addEventListener("click", openDrawer);

function openSearch() {
  els.search.hidden = false;
  els.btnSearch.setAttribute("aria-expanded", "true");
  els.searchInput.focus();
}
function closeSearch() {
  els.search.hidden = true;
  els.btnSearch.setAttribute("aria-expanded", "false");
  if (state.query) { state.query = ""; els.searchInput.value = ""; render(); }
}
els.btnSearch.addEventListener("click", openSearch);
els.searchClose.addEventListener("click", closeSearch);

let searchTimer;
els.searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = els.searchInput.value.trim(); render(); window.scrollTo(0, 0); }, 200);
});
els.search.addEventListener("submit", (e) => { e.preventDefault(); els.searchInput.blur(); });
els.searchInput.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSearch(); });

new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting) more();
}, { rootMargin: "800px" }).observe(els.sentinel);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    checkForUpdates();
    document.querySelectorAll(".story time").forEach((t) => { t.textContent = relTime(t.getAttribute("datetime")); });
  }
});

/* ---------- arranque ---------- */

async function start() {
  applySettings();
  state.route = parseRoute();
  renderTabbar();
  renderSkeleton();
  setupInstall();
  if (standalone) setupPullToRefresh();
  try {
    await loadIndex();
  } catch {
    els.page.replaceChildren(emptyNode("Aún no hay ninguna edición",
      "La primera edición se publicará en cuanto se ejecute la actualización diaria. Vuelve en unos minutos."));
    return;
  }
  const first = state.index.days[0]?.date;
  if (!first) {
    els.page.replaceChildren(emptyNode("Aún no hay ninguna edición", "Vuelve en unos minutos."));
    return;
  }
  await loadDay(first);
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

start();
