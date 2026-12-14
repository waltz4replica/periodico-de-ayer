#!/usr/bin/env python3
"""Descarga las noticias de los feeds RSS configurados y genera la edición del día.

Solo usa la biblioteca estándar de Python, así que no hace falta instalar nada.

Genera, dentro de app/data/:
  - AAAA-MM-DD.json  → la edición de ese día (hora de Madrid)
  - index.json       → la lista de ediciones disponibles, las categorías y el estado de cada fuente

Cada noticia recibe una o varias categorías: la de su fuente y las que encajen con las palabras
clave de feeds.json (así una noticia de El País sobre un ciberataque aparece también en
«Ciberseguridad»).
"""

from __future__ import annotations

import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
FEEDS_FILE = Path(os.environ.get("FEEDS_FILE", ROOT / "feeds.json"))
DATA_DIR = Path(os.environ.get("DATA_DIR", ROOT / "app" / "data"))

USER_AGENT = (
    "Mozilla/5.0 (compatible; MiPeriodico/1.0; lector RSS personal)"
)

NS = {
    "atom": "http://www.w3.org/2005/Atom",
    "media": "http://search.yahoo.com/mrss/",
    "content": "http://purl.org/rss/1.0/modules/content/",
    "dc": "http://purl.org/dc/elements/1.1/",
}

# Tipo de pieza según la dirección o el titular: opinión y contenido patrocinado se marcan
# para no confundirlos con información.
KIND_RULES = [
    ("patrocinado", re.compile(
        r"/(branded|branded-content|brand-?content|bc|brands|patrocinad[oa]s?|contenido-patrocinado|"
        r"publirreportaje|escaparate|promociones|sponsored|partner-content)(/|-|$)|^(patrocinado|publirreportaje|"
        r"contenido patrocinado|sponsored)\b", re.I)),
    # Ofertas, chollos y guías de compra
    ("oferta", re.compile(
        r"/(compras|ofertas?|ofertas-descuentos|chollos?|descuentos?|showroom|guias?-de-compras?|favorito)(/|-|$)|"
        r"(xataka|xatakamovil|genbeta|3djuegos|vidaextra)\.com/seleccion/|"
        r"\bchollos?\b|\b(en|de|su) oferta\b|\bofert[oó]n\b|\d+ ?% de descuento|descuentos? de hasta|"
        r"con descuento|a mitad de precio|precio (m[ií]nimo|hist[oó]rico|de risa|de outlet)|desploma su precio|"
        r"baja de precio|c[oó]digo (de )?descuento|c[oó]digo promocional|\bcup[oó]n(es)?\b|% off\b|\bdeals?\b|"
        r"black friday.*\b(ofertas?|descuentos?|rebaj|precio|regalo|ahorr|chollo)|"
        r"\b(ofertas?|descuentos?|rebaj\w*|chollos?)\b.*black friday|para regalar|calidad[- ]precio", re.I)),
    # Poco relevante: loterías, sorteos, horóscopo
    ("menor", re.compile(
        r"/(loterias?|horoscopo|sorteos?)(/|-|$)|^hor[oó]scopo|\bloter[ií]a (nacional|de navidad)\b.*\b(comprobar|"
        r"comprueba|premiados|resultados?)|\b(comprobar|comprueba)\b.*\b(sorteo|loter[ií]a|primitiva|bonoloto|"
        r"euromillones)", re.I)),
    ("opinion", re.compile(
        r"/(opinion|opiniones|tribuna|tribunas|editorial|editoriales|columnas?|firmas|"
        r"columnistas|blogs?|cartas-al-director|el-mirador|analisis-opinion)(/|-|$)|"
        r"^(opini[oó]n|editorial|tribuna|columna|an[aá]lisis)\s*[|:]", re.I)),
]


def kind_of(item: dict) -> str:
    path = item["link"].split("://", 1)[-1].split("/", 1)[-1].lower()
    for kind, pattern in KIND_RULES:
        if pattern.search("/" + path) or pattern.search(item["title"]):
            return kind
    return ""


IMG_RE = re.compile(r"<img[^>]+src=[\"']([^\"']+)[\"']", re.I)
TAG_RE = re.compile(r"<[^>]+>")
SPACE_RE = re.compile(r"\s+")


# ---------------------------------------------------------------- utilidades


def load_config() -> dict:
    with FEEDS_FILE.open(encoding="utf-8") as fh:
        return json.load(fh)


def fetch(url: str, timeout: int = 25, retries: int = 2) -> bytes:
    last_error: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            last_error = exc
            if 400 <= exc.code < 500:
                break  # la dirección no existe o no nos deja: reintentar no sirve
            time.sleep(2 * (attempt + 1))
        except Exception as exc:  # noqa: BLE001 — cualquier otro fallo de red se reintenta
            last_error = exc
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"no se pudo descargar: {last_error}")


FILLER_RE = re.compile(r"^(leer( m[aá]s)?|seguir leyendo|sigue leyendo|read more|continue reading)\W*$", re.I)


POSTED_RE = re.compile(r"\s*(The post .{0,300}? appeared first on .*|La entrada .{0,300}? se public[oó] primero en .*)$", re.I)


def clean_summary(text: str) -> str:
    """Descarta resúmenes vacíos o de relleno («Leer», «Seguir leyendo…», restos cortados)."""
    text = POSTED_RE.sub("", text).strip()
    return "" if len(text) < 25 or FILLER_RE.match(text) else text


def clean_text(raw: str | None, limit: int = 300) -> str:
    if not raw:
        return ""
    # Algunos feeds escapan el HTML dos veces (p. ej. «&amp;nbsp;»), así que desescapamos antes y después
    text = TAG_RE.sub(" ", html.unescape(raw))
    text = html.unescape(text)
    text = SPACE_RE.sub(" ", text).strip()
    if len(text) > limit:
        cut = text[:limit].rsplit(" ", 1)[0]
        text = cut.rstrip(",.;:") + "…"
    return text


def safe_url(url: str | None) -> str:
    if not url:
        return ""
    url = html.unescape(url.strip())
    if url.startswith("//"):
        url = "https:" + url
    if url.startswith("http://"):
        url = "https://" + url[len("http://"):]
    return url if url.startswith("https://") else ""


def parse_date(value: str | None) -> datetime | None:
    if not value:
        return None
    value = value.strip()
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        dt = None
    if dt is None:
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def text_of(el: ET.Element | None) -> str:
    if el is None:
        return ""
    return "".join(el.itertext()).strip()


def find_image(item: ET.Element, *html_blobs: str) -> str:
    # 1) media:content / media:thumbnail (también dentro de media:group)
    best, best_w = "", -1
    for tag in ("media:content", "media:group/media:content", "media:thumbnail",
                "media:group/media:thumbnail"):
        for el in item.findall(tag, NS):
            url = el.get("url")
            medium = (el.get("medium") or "").lower()
            mime = (el.get("type") or "").lower()
            if not url or (medium and medium != "image") or (mime and not mime.startswith("image")):
                continue
            try:
                width = int(el.get("width") or 0)
            except ValueError:
                width = 0
            if width > best_w:
                best, best_w = url, width
    if best:
        return safe_url(best)
    # 2) enclosure de tipo imagen
    for el in item.findall("enclosure"):
        if (el.get("type") or "").lower().startswith("image") and el.get("url"):
            return safe_url(el.get("url"))
    for el in item.findall("atom:link", NS):
        if el.get("rel") == "enclosure" and (el.get("type") or "").startswith("image"):
            return safe_url(el.get("href"))
    # 3) primera <img> del HTML de la descripción
    for blob in html_blobs:
        match = IMG_RE.search(blob or "")
        if match:
            return safe_url(match.group(1))
    return ""


# ---------------------------------------------------------------- parseo


def parse_feed(data: bytes, feed: dict) -> list[dict]:
    root = ET.fromstring(data)
    items: list[dict] = []

    if root.tag.endswith("feed"):  # Atom
        entries = root.findall("atom:entry", NS)
        for e in entries:
            link = ""
            for l in e.findall("atom:link", NS):
                if l.get("rel", "alternate") == "alternate":
                    link = l.get("href", "")
                    break
            summary_html = text_of(e.find("atom:summary", NS))
            content_html = text_of(e.find("atom:content", NS))
            items.append({
                "title": clean_text(text_of(e.find("atom:title", NS)), 220),
                "link": safe_url(link),
                "summary": clean_text(summary_html or content_html),
                "image": find_image(e, summary_html, content_html),
                "date": parse_date(text_of(e.find("atom:published", NS))
                                   or text_of(e.find("atom:updated", NS))),
            })
    else:  # RSS 2.0 / RDF
        entries = root.findall("./channel/item") or root.findall(".//item") \
            or root.findall(".//{http://purl.org/rss/1.0/}item")
        for it in entries:
            desc_html = text_of(it.find("description"))
            content_html = text_of(it.find("content:encoded", NS))
            title = text_of(it.find("title"))
            publisher = text_of(it.find("source"))  # Google News añade « - Medio» al titular
            if publisher and title.endswith(f" - {publisher}"):
                title = title[: -len(publisher) - 3]
                desc_html = content_html = ""  # su descripción solo repite el titular
            items.append({
                "title": clean_text(title, 220),
                "link": safe_url(text_of(it.find("link")) or text_of(it.find("guid"))),
                "summary": clean_text(desc_html or content_html),
                "image": find_image(it, desc_html, content_html),
                "date": parse_date(text_of(it.find("pubDate")) or text_of(it.find("dc:date", NS))),
            })

    result = []
    for it in items[: feed.get("max", 40)]:
        if not it["title"] or not it["link"]:
            continue
        # Si el resumen solo repite el titular, no lo mostramos
        if it["summary"].lower().startswith(it["title"].lower()[:60]):
            it["summary"] = it["summary"][len(it["title"]):].lstrip(" .-–—:")
        it["summary"] = "" if feed.get("no_summary") else clean_summary(it["summary"])
        if feed.get("strip_suffix") and it["title"].endswith(feed["strip_suffix"]):
            it["title"] = it["title"][: -len(feed["strip_suffix"])].strip()
            it["summary"] = ""  # en Google News el resumen solo repite el titular
        it["id"] = hashlib.sha1(it["link"].encode()).hexdigest()[:12]
        it["source"] = feed["id"]
        result.append(it)
    return result



# ---------------------------------------------------------------- vulnerabilidades (NVD y CISA KEV)

NVD_API = "https://services.nvd.nist.gov/rest/json/cves/2.0"
SEVERITY_ES = {"CRITICAL": "critica", "HIGH": "alta", "MEDIUM": "media", "LOW": "baja"}


def first_sentence(text: str, limit: int = 140) -> str:
    """Un titular a partir de la descripción de la CVE.

    Cambia la frase de presentación («X is a library for…») por el nombre del producto y, si la primera frase dice poco
    («A vulnerability was found in X.»), le añade la siguiente.
    """
    text = re.sub(r"\s+", " ", text).strip()
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z])", text)
    intro = re.match(r"^([^.]{0,60}?) (is|are) (an?|the) ", parts[0])
    if len(parts) > 1 and intro:
        parts = [intro.group(1) + ": " + parts[1], *parts[2:]]  # «X: Prior to 1.2, …»
    out = parts[0]
    for extra in parts[1:]:
        if len(out) >= 80:
            break
        out += " " + extra
    return out if len(out) <= limit else out[:limit].rsplit(" ", 1)[0] + "…"


def cvss_of(cve: dict) -> tuple[float, str]:
    """La puntuación CVSS más alta publicada (v4.0, v3.1 o v3.0) y su gravedad."""
    best = (0.0, "")
    for key in ("cvssMetricV40", "cvssMetricV31", "cvssMetricV30"):
        for m in cve.get("metrics", {}).get(key, []):
            data = m.get("cvssData", {})
            score = float(data.get("baseScore") or 0)
            if score > best[0]:
                best = (score, data.get("baseSeverity", ""))
    return best


def cve_item(feed: dict, cve_id: str, title: str, summary: str, date: datetime | None, **extra) -> dict:
    link = f"https://nvd.nist.gov/vuln/detail/{cve_id}"
    if summary.startswith(title):  # no repetir en el resumen la frase que ya es el titular
        summary = summary[len(title):].strip()
    return {"title": f"{cve_id}: {title}", "link": link, "summary": clean_text(summary),
            "image": "", "date": date, "source": feed["id"],
            "id": hashlib.sha1(link.encode()).hexdigest()[:12], **extra}


def read_nvd(feed: dict, now: datetime, max_age: timedelta) -> list[dict]:
    """CVE publicadas en el NVD en el periodo, solo las graves (o explotadas)."""
    fmt = "%Y-%m-%dT%H:%M:%S.000"
    start, end = (now - max_age).strftime(fmt), now.strftime(fmt)
    min_score = float(feed.get("min_score", 9.0))
    out, index = [], 0
    while True:
        url = (f"{NVD_API}?pubStartDate={start}&pubEndDate={end}&noRejected"
               f"&resultsPerPage=2000&startIndex={index}")
        data = json.loads(fetch(url, timeout=60))
        vulns = data.get("vulnerabilities", [])
        for v in vulns:
            cve = v.get("cve", {})
            score, sev = cvss_of(cve)
            kev = bool(cve.get("cisaExploitAdd"))
            if score < min_score and not kev:
                continue
            desc = next((d["value"] for d in cve.get("descriptions", []) if d.get("lang") == "en"), "")
            out.append(cve_item(feed, cve["id"], first_sentence(desc), desc,
                                parse_date(cve.get("published", "") + "Z"),
                                score=score, severity=SEVERITY_ES.get(sev, ""), **({"kev": True} if kev else {})))
        index += len(vulns)
        if not vulns or index >= data.get("totalResults", 0) or index >= 6000:
            break
        time.sleep(6)  # sin clave, el NVD permite 5 peticiones cada 30 s
    out.sort(key=lambda it: it["score"], reverse=True)
    return out[: feed.get("max", 40)]


def read_kev(feed: dict, now: datetime, max_age: timedelta) -> list[dict]:
    """Catálogo de CISA de vulnerabilidades que se están explotando ya (KEV)."""
    data = json.loads(fetch(feed["url"], timeout=60))
    out = []
    for v in data.get("vulnerabilities", []):
        date = parse_date(v.get("dateAdded", "") + "T00:00:00Z")
        if not date or now - date > max_age:
            continue
        ransomware = v.get("knownRansomwareCampaignUse") == "Known"
        out.append(cve_item(feed, v["cveID"], v.get("vulnerabilityName") or v.get("product", ""),
                            v.get("shortDescription", ""), date, kev=True,
                            **({"ransomware": True} if ransomware else {})))
    return out


API_READERS = {"nvd": read_nvd, "kev": read_kev}


def google_news_url(site: str, hours: float) -> str:
    days = max(1, -(-int(hours) // 24))
    query = urllib.parse.quote_plus(f"site:{site} when:{days}d")
    return f"https://news.google.com/rss/search?q={query}&hl=es&gl=ES&ceid=ES:es"


def read_feed(feed: dict, now: datetime, max_age: timedelta) -> tuple[dict, list[dict]]:
    """Prueba la URL principal y, si no trae noticias recientes, las de reserva.

    Si la fuente tiene «site», la última reserva es una búsqueda de ese sitio en Google News.
    """
    max_age = timedelta(hours=feed.get("max_age_hours", max_age.total_seconds() / 3600))
    if feed.get("api") in API_READERS:
        try:
            items = API_READERS[feed["api"]](feed, now, max_age)
        except Exception as exc:  # noqa: BLE001
            print(f"✘ {feed['name']}: {exc}", file=sys.stderr)
            return {"ok": False, "error": str(exc)[:200]}, []
        print(f"✔ {feed['name']}: {len(items)} vulnerabilidades")
        return {"ok": True, "count": len(items)}, items
    urls = [feed["url"], *feed.get("fallbacks", [])]
    if feed.get("site"):
        urls.append(google_news_url(feed["site"], max_age.total_seconds() / 3600))
    problems = []
    for n, url in enumerate(urls):
        label = feed["name"] + (f" (reserva {n})" if n else "")
        try:
            items = parse_feed(fetch(url), feed)
        except Exception as exc:  # noqa: BLE001 — una fuente rota no debe parar las demás
            problems.append(str(exc)[:120])
            print(f"✘ {label}: {exc}", file=sys.stderr)
            continue
        dated = [it["date"] for it in items if it["date"]]
        newest = max(dated) if dated else None
        recent = [it for it in items if not it["date"] or now - it["date"] <= max_age]
        if recent:
            print(f"✔ {label}: {len(recent)} noticias recientes de {len(items)}")
            return {"ok": True, "count": len(recent)}, recent
        when = newest.isoformat(timespec="minutes") if newest else "sin fecha"
        problems.append(f"sin noticias recientes (la más nueva: {when})")
        print(f"✘ {label}: {len(items)} noticias, ninguna reciente (la más nueva: {when}) — {url}",
              file=sys.stderr)
    return {"ok": False, "error": "; ".join(problems)[:200]}, []


# ---------------------------------------------------------------- categorías


def as_list(value) -> list[str]:
    if not value:
        return []
    return [value] if isinstance(value, str) else list(value)


class Categorizer:
    """Asigna categorías a cada noticia según su fuente y las palabras clave."""

    def __init__(self, config: dict):
        self.cats = {c["id"]: c for c in config.get("categories", [])}
        self.feed_cats = {f["id"]: as_list(f.get("category")) for f in config["feeds"]}
        self.summary_scope = set(config.get("summary_scope", []))
        self.rules = []
        for c in self.cats.values():
            if c.get("keywords"):
                pattern = re.compile("|".join(f"(?:{k})" for k in c["keywords"]), re.I)
                self.rules.append((c["id"], pattern, set(c.get("scope", []))))

    def with_parents(self, ids: list[str]) -> list[str]:
        out: list[str] = []
        for cid in ids:
            while cid and cid not in out:
                out.append(cid)
                cid = self.cats.get(cid, {}).get("parent")
        return out

    def __call__(self, item: dict) -> list[str]:
        base = self.feed_cats.get(item["source"]) or as_list(item.get("cats"))[:1]
        if any(self.cats.get(c, {}).get("isolated") for c in base):
            return [c for c in base if c in self.cats]
        found = list(base)
        own = set(self.with_parents(base))
        # En las fuentes generalistas solo miramos el titular: el resumen suele mencionar
        # temas de pasada («…y la IA está alterando…») y mete ruido.
        text = item["title"]
        if own & self.summary_scope:
            text += " " + item.get("summary", "")
        for cid, pattern, scope in self.rules:
            if cid in found or (scope and not scope & own):
                continue
            if pattern.search(text):
                found.append(cid)
        return [c for c in self.with_parents(found) if c in self.cats]


# ---------------------------------------------------------------- principal


def main() -> int:
    config = load_config()
    tz = ZoneInfo(config.get("timezone", "Europe/Madrid"))
    keep_days = int(config.get("keep_days", 30))
    max_age = timedelta(hours=int(config.get("max_age_hours", 36)))

    now = datetime.now(timezone.utc)
    today = now.astimezone(tz).date().isoformat()
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    feeds = [f for f in config["feeds"] if f.get("enabled", True) is not False]
    fresh: list[dict] = []
    status: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = pool.map(lambda f: read_feed(f, now, max_age), feeds)
        for feed, (st, recent) in zip(feeds, results):
            status[feed["id"]] = st
            fresh.extend(recent)

    # Mezclamos con lo que ya tuviera la edición de hoy (si se ejecuta varias veces al día)
    day_file = DATA_DIR / f"{today}.json"
    by_id: dict[str, dict] = {}
    if day_file.exists():
        for it in json.loads(day_file.read_text(encoding="utf-8")).get("items", []):
            by_id[it["id"]] = it

    for it in fresh:
        date = it["date"] or now
        it["date"] = min(date, now).isoformat(timespec="seconds").replace("+00:00", "Z")
        by_id.setdefault(it["id"], it)

    # Fuera titulares basura (fichas de directorio, sorteos…), también de las ya guardadas
    junk = [re.compile(p, re.I) for p in config.get("exclude_titles", [])]
    for key in [k for k, it in by_id.items() if any(p.search(it["title"]) for p in junk)]:
        del by_id[key]

    # (Re)calculamos las categorías de todas, también de las que ya estaban en la edición
    categorize = Categorizer(config)
    for it in by_id.values():
        it["summary"] = clean_summary(it.get("summary", ""))
        it.pop("section", None)
        it["cats"] = categorize(it)
        kind = kind_of(it)
        if kind:
            it["kind"] = kind
        else:
            it.pop("kind", None)

    items = sorted(by_id.values(), key=lambda x: x["date"], reverse=True)
    if items or not day_file.exists():
        day_file.write_text(
            json.dumps({"date": today, "updated": now.isoformat(timespec="seconds"),
                        "items": items}, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    # Limpieza de ediciones antiguas e índice
    cutoff = (now.astimezone(tz).date() - timedelta(days=keep_days)).isoformat()
    days = []
    for f in sorted(DATA_DIR.glob("????-??-??.json"), reverse=True):
        if f.stem < cutoff:
            f.unlink()
            continue
        count = len(json.loads(f.read_text(encoding="utf-8")).get("items", []))
        if count:
            days.append({"date": f.stem, "count": count})

    index = {
        "title": config.get("title", "Mi Periódico"),
        "updated": now.isoformat(timespec="seconds"),
        "categories": [
            {"id": c["id"], "name": c["name"], **({"parent": c["parent"]} if c.get("parent") else {})}
            for c in config.get("categories", [])
        ],
        "sources": [
            {"id": f["id"], "name": f["name"], "category": as_list(f.get("category")),
             "color": f.get("color", ""), "lang": f.get("lang", "es"),
             **{k: f[k] for k in ("type", "lean", "lean_basis", "country") if f.get(k)},
             **status.get(f["id"], {"ok": False})}
            for f in feeds
        ],
        "days": days,
    }
    (DATA_DIR / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8"
    )

    ok = sum(1 for s in status.values() if s["ok"])
    print(f"\nEdición {today}: {len(items)} noticias de {ok}/{len(status)} fuentes")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
