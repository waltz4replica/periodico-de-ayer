// Prueba de humo de la app: la abre en un navegador de verdad con los datos del repositorio,
// recorre todas las páginas, usa las funciones principales y falla si algo se rompe.
//   cd tests && npm install && npx playwright install chromium && npm test
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP = join(ROOT, "app");
const OUT = join(ROOT, "tests", "capturas");
const PORT = 8700 + Math.floor(Math.random() * 200);
const URL = `http://127.0.0.1:${PORT}/`;

const failures = [];
const check = (ok, msg) => { console.log(`${ok ? "✔" : "✘"} ${msg}`); if (!ok) failures.push(msg); };

// 1. Comprobación estática: index.html y el service worker deben pedir la misma versión de
//    styles.css y app.js. Si no coinciden, el móvil mezcla versiones y la app se queda en blanco.
const html = readFileSync(join(APP, "index.html"), "utf8");
const sw = readFileSync(join(APP, "sw.js"), "utf8");
for (const asset of ["styles.css", "app.js"]) {
  const v = html.match(new RegExp(`${asset.replace(".", "\\.")}\\?v=(\\w+)`))?.[1];
  check(v && sw.includes(`${asset}?v=${v}`), `${asset}: index.html y sw.js piden la misma versión (v=${v})`);
}
const swVersion = sw.match(/VERSION = "v?(\w+)"/)?.[1];
const htmlVersion = html.match(/app\.js\?v=(\w+)/)?.[1];
check(swVersion === htmlVersion, `la versión del service worker (${swVersion}) coincide con la de los archivos (${htmlVersion})`);

// 2. Servidor local
const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], { cwd: APP, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 1000));

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true, serviceWorkers: "block" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(`${page.url()}: ${e.message}`));
page.on("console", (m) => {
  if (m.type() === "error" && !/Failed to load resource|ERR_FAILED|net::/.test(m.text())) errors.push(`${page.url()}: ${m.text()}`);
});
// Nada de internet: las imágenes y enlaces de los periódicos no hacen falta para probar la app
await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());

const visit = async (hash, wait = 600) => {
  await page.goto(URL + hash);
  await page.waitForTimeout(wait);
};
const count = (sel) => page.locator(sel).count();

try {
  mkdirSync(OUT, { recursive: true });

  // 3. Todas las páginas cargan y pintan algo
  await visit("", 1500);
  const stories = await count(".story");
  check(stories >= 10, `la portada muestra noticias (${stories})`);
  check(await count(".block.important") === 1, "la portada tiene «Lo importante hoy»");
  await page.screenshot({ path: join(OUT, "portada.png") });

  const index = JSON.parse(readFileSync(join(APP, "data", "index.json"), "utf8"));
  const routes = ["#/importante", "#/s/all", "#/medios", "#/etiquetas", "#/ajustes", "#/ocultas", "#/guardadas", "#/yo",
    ...index.categories.map((c) => `#/s/${c.id}`), ...index.sources.slice(0, 5).map((s) => `#/medio/${s.id}`)];
  for (const r of routes) {
    await visit(r, 300);
    const text = (await page.locator("#page").innerText()).trim();
    check(text.length > 20, `${r} se pinta`);
  }

  // 4. Funciones principales
  await visit("", 1000);
  await page.locator(".story .save").first().click();
  check(await page.locator("#tabbar .badge").innerText() === "1", "guardar una noticia suma 1 en la pestaña «Tú»");

  const target = page.locator(".story").nth(1);
  const title = (await target.locator("h2, h3").first().innerText()).trim();
  await target.locator(".dismiss").click();
  await page.locator(".option", { hasText: "Ocultar esta noticia" }).click();
  await page.waitForTimeout(300);
  const titles = await page.locator(".story h2, .story h3").allInnerTexts();
  check(!titles.map((t) => t.trim()).includes(title), "«No me interesa» oculta la noticia");
  await visit("#/ocultas");
  check((await page.locator("#page").innerText()).includes(title), "la noticia ocultada aparece en «Ocultas»");
  await visit("", 800);

  await page.click("#btn-search");
  await page.fill("#search-input", "gobierno");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  check(await count(".story") > 0, "el buscador encuentra noticias");
  await page.click("#tabbar .tab >> nth=1");
  await page.waitForTimeout(400);
  check(await page.locator("#search").isHidden(), "cambiar de pestaña cierra la búsqueda");

  await visit("#/yo");
  await page.fill(".add-row input", "España");
  await page.click(".add-row button");
  await page.waitForTimeout(300);
  check(await count(".pills .pill") >= 1, "seguir un tema en «Tú»");

  await visit("#/ajustes");
  await page.click(".segmented button:has-text('Oscuro')");
  check(await page.evaluate(() => document.documentElement.dataset.theme) === "dark", "el tema oscuro se aplica");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("button:has-text('Exportar')")]);
  const backup = JSON.parse(readFileSync(await download.path(), "utf8"));
  check(backup.app === "mi-periodico" && backup.profile?.terms?.includes("España"), "la copia de seguridad incluye lo que sigues");
  await page.screenshot({ path: join(OUT, "ajustes.png") });

  // 5. Compartir: usa el menú del sistema (aquí simulado)
  await visit("", 800);
  await page.evaluate(() => { window.__shared = null; navigator.share = async (d) => { window.__shared = d; }; });
  await page.locator(".story .share").first().click();
  await page.waitForTimeout(200);
  const shared = await page.evaluate(() => window.__shared);
  check(Boolean(shared?.url?.startsWith("http") && shared.title), "compartir pasa el titular y el enlace");

  // 5b. Varios medios con la misma noticia: tocar el titular abre el menú para elegir medio
  await visit("", 800);
  const multi = page.locator(".story:has(.tags .multi)").first();
  check(await multi.count() === 1, "las noticias que cuentan varios medios lo indican");
  const n = parseInt(await multi.locator(".multi").innerText(), 10);
  await multi.locator(":scope > a").click();
  await page.waitForTimeout(300);
  const rows = await count("#sheet[open] .cover-row");
  check(rows === n && rows >= 2, `tocar el titular abre el menú con los ${n} medios (${rows})`);
  await page.screenshot({ path: join(OUT, "medios.png") });
  const [popup] = await Promise.all([ctx.waitForEvent("page"), page.locator("#sheet .cover-row").nth(1).click()]);
  await popup.close();
  await page.waitForTimeout(200);
  check(!(await page.locator("#sheet").evaluate((d) => d.open)), "elegir un medio abre su noticia y cierra el menú");
  check(await multi.evaluate((n) => n.classList.contains("read")), "la noticia queda marcada como leída");

  // 6. Novedades: si la última visita conocía solo parte de las noticias, el resto salen como nuevas
  // La «visita anterior» fue justo cuando llegó la noticia más reciente y no conocía las 20 últimas.
  // Se escribe antes de que arranque la app (una sola vez), porque la app guarda la visita al salir.
  const today = JSON.parse(readFileSync(join(APP, "data", `${index.days[0].date}.json`), "utf8")).items
    .sort((a, b) => b.date.localeCompare(a.date));
  const fake = JSON.stringify({ at: Date.parse(today[0].date), ids: today.slice(20).map((i) => i.id) });
  await page.addInitScript((v) => {
    if (sessionStorage.getItem("fakeVisit")) return;
    sessionStorage.setItem("fakeVisit", "1");
    localStorage.setItem("lastVisit", v);
  }, fake);
  await page.reload();
  await page.waitForTimeout(1200);
  const banner = page.locator(".news-banner");
  check(await banner.count() === 1, `la portada avisa de las noticias nuevas (${await banner.innerText().catch(() => "")})`);
  check(await count(".story .new-dot") > 0, "las noticias nuevas llevan su marca");
  await banner.click();
  await page.waitForTimeout(500);
  check(await count(".story") > 0, "la página de nuevas muestra noticias");

  // 7. Buscar en días anteriores
  await visit("", 800);
  await page.click("#btn-search");
  await page.fill("#search-input", "gobierno");
  await page.waitForTimeout(600);
  const todayCount = await count(".story");
  const older = page.locator("button", { hasText: "días anteriores" });
  if (index.days.length > 1) {
    await older.click();
    await page.waitForTimeout(2500);
    const txt = await page.locator(".section-head").innerText();
    check(/días anteriores/.test(txt) && (await page.evaluate(() => state.list.length)) >= todayCount,
      "buscar también en días anteriores");
  }
  await page.click("#search-close");

  // 8. Deslizar hacia abajo para actualizar (en la app instalada)
  await visit("", 800);
  await page.evaluate(() => { setupPullToRefresh(); window.__refreshed = 0; const r = loadIndex; loadIndex = async () => { window.__refreshed++; return r(); }; });
  await page.evaluate(() => {
    const t = (y) => [new Touch({ identifier: 1, target: document.body, clientX: 200, clientY: y })];
    window.dispatchEvent(new TouchEvent("touchstart", { touches: t(100) }));
    window.dispatchEvent(new TouchEvent("touchmove", { touches: t(260) }));
    window.dispatchEvent(new TouchEvent("touchend", { touches: [] }));
  });
  await page.waitForTimeout(1200);
  check(await page.evaluate(() => window.__refreshed) === 1, "deslizar hacia abajo comprueba si hay noticias nuevas");

  // 9. Recargar con todo lo guardado sigue funcionando (datos viejos o raros en el móvil)
  await visit("", 1000);
  check(await count(".story") >= 10, "la portada sigue funcionando tras recargar con datos guardados");
} catch (e) {
  failures.push(`error en la prueba: ${e.message}`);
  console.log("✘", e.message);
  await page.screenshot({ path: join(OUT, "error.png") }).catch(() => {});
} finally {
  await browser.close();
  server.kill();
}

for (const e of errors) check(false, `error de JavaScript: ${e}`);
if (!errors.length) check(true, "sin errores de JavaScript");
console.log(failures.length ? `\n${failures.length} fallos` : "\nTodo bien");
process.exit(failures.length ? 1 : 0);
