import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { parse } from "acorn";
import { createLatestRequestFence } from "../scripts/clock-app.mjs";
import { formatDate, getSeikoku, getJishin } from "../scripts/formatters.mjs";
import { createKanjiConversionService } from "../scripts/kanji-conversion.mjs";
import { KANJI_VARIANT_PAIRS } from "../vendor/kanji-fallback.mjs";
const root = new URL("../", import.meta.url);
const read = file => readFile(new URL(file, root), "utf8");
const bootstrap = await read("bootstrap.js");
const legacy = await read("legacy/clock.js");
const config = await read("shared/config.js");

// Acorn's ES5 mode also accepts block-level function declarations that
// strict ES5 engines may reject. Reuse its AST to enforce the SourceElement
// boundary without another parser or dependency.
function assertEs5SourceElements(source) {
  function visit(node, parent, grandparent) {
    if (node.type === "FunctionDeclaration") {
      const inFunctionBody = parent?.type === "BlockStatement" &&
        (grandparent?.type === "FunctionDeclaration" || grandparent?.type === "FunctionExpression") &&
        grandparent.body === parent;
      assert.ok(parent?.type === "Program" || inFunctionBody,
        "ES5 function declaration outside program or function body");
    }
    for (const child of Object.values(node)) {
      for (const value of Array.isArray(child) ? child : [child]) {
        if (value && typeof value.type === "string") visit(value, node, parent);
      }
    }
  }
  visit(parse(source, { ecmaVersion: 5 }));
}

test("ES5 source-element check rejects block functions but permits normal declarations and expressions", () => {
  assert.throws(() => assertEs5SourceElements('"use strict"; if (true) { function failed() {} }'));
  assert.throws(() => assertEs5SourceElements('"use strict"; function outer() { if (true) { function failed() {} } }'));
  assert.doesNotThrow(() => assertEs5SourceElements('"use strict"; function outer() { function nested() {} if (true) { var failed = function () {}; } }'));
});

test("all files executed by iOS 9 parse as ES5", async () => {
  for (const file of ["bootstrap.js", "shared/config.js", "legacy/clock.js"]) {
    assert.doesNotThrow(() => assertEs5SourceElements(file === "bootstrap.js" ? bootstrap : file === "shared/config.js" ? config : legacy), file);
  }
  const html = await read("legacy/index.html");
  assert.doesNotMatch(html, /type=["']module/);
});

function boot({ old = false, loading = false, css = true, search = "", base = "https://example.com/standby-display/index.html", api = {} } = {}) {
  let redirect;
  let appended;
  const timers = new Map();
  const attrs = {};
  const listeners = {};
  const window = {
    fetch() {}, Promise, Map, Set, URL, URLSearchParams, PointerEvent() {},
    requestAnimationFrame() {}, CSS: { supports: () => css },
    setTimeout(fn) { timers.set(1, fn); return 1; }, clearTimeout(id) { timers.delete(id); },
    location: { search, hash: "#clock", replace(url) { redirect = new URL(url, base).href; } },
    ...api,
  };
  const document = {
    readyState: loading ? "loading" : "complete",
    addEventListener(name, fn) { listeners[name] = fn; },
    createElement: () => old ? {} : { noModule: false },
    head: { appendChild(script) { appended = script; } },
    documentElement: { setAttribute(key, value) { attrs[key] = value; } },
  };
  vm.runInNewContext(bootstrap, { window, document });
  return { window, timers, attrs, listeners, get script() { return appended; }, get redirect() { return redirect; } };
}
test("old devices redirect in head while modern startup waits for DOM", () => {
  const old = boot({ old: true, loading: true });
  assert.match(old.redirect, /\/legacy\//);
  const modern = boot({ loading: true });
  assert.equal(modern.script, undefined);
  modern.listeners.DOMContentLoaded();
  assert.equal(modern.script.type, "module");
});
test("iOS 9-like missing modules selects legacy before loading modern code", () => {
  const state = boot({ old: true, search: "?sec=0&bg=112233" });
  assert.equal(state.redirect, "https://example.com/standby-display/legacy/?sec=0&bg=112233#clock");
  assert.equal(state.script, undefined);
});
test("missing required CSS or runtime APIs selects legacy", () => {
  assert.match(boot({ css: false }).redirect, /\/legacy\//);
  assert.match(boot({ api: { fetch: undefined } }).redirect, /\/legacy\//);
  assert.match(boot({ api: { PointerEvent: undefined } }).redirect, /\/legacy\//);
});
test("healthy modern renderer cancels fallback even while APIs are pending", () => {
  const state = boot();
  assert.equal(state.script.type, "module");
  state.window.StandbyBoot.moduleParsed = true;
  state.script.onload();
  state.window.StandbyBoot.ready();
  assert.equal(state.attrs["data-clock-mode"], "modern");
  assert.equal(state.timers.size, 0);
  state.script.onerror();
  assert.equal(state.redirect, undefined);
});
test("module parse failure, download failure and stalled startup fall back", () => {
  const syntax = boot(); syntax.script.onload(); assert.match(syntax.redirect, /\/legacy\//);
  const network = boot(); network.script.onerror(); assert.match(network.redirect, /\/legacy\//);
  const stalled = boot(); stalled.timers.get(1)(); assert.match(stalled.redirect, /\/legacy\//);
});
test("manual modes preserve settings and fallback does not force a redirect loop", () => {
  assert.match(boot({ search: "?mode=legacy&sec=0" }).redirect, /legacy\/\?sec=0#clock$/);
  const state = boot({ old: true, search: "?sec=0&mode=modern&bg=112233" });
  assert.equal(state.redirect, undefined);
  state.script.onerror();
  assert.match(state.redirect, /legacy\/\?sec=0&bg=112233#clock$/);
});

function legacyPage({ search = "", storage = "{}", blockedStorage = false, when = new Date(2026, 8, 7, 13, 5, 9), locate = false, oldConfig = false } = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: "", style: {}, href: "" });
    return elements.get(id);
  };
  const requests = [];
  const intervals = [];
  let current = when;
  let locationCalls = 0;
  class ClockDate extends Date { constructor(value) { super(arguments.length ? value : current); } }
  function XHR() { requests.push(this); }
  XHR.prototype.open = function (method, url) { this.url = url; };
  XHR.prototype.send = function () {};
  const window = { XMLHttpRequest: XHR, location: { search, hash: "#clock" },
    localStorage: { getItem() { if (blockedStorage) throw Error("blocked"); return storage; } },
    setInterval(fn, ms) { intervals.push({ fn, ms }); } };
  const document = { getElementById: element, querySelector: element, body: element("body") };
  const navigator = locate ? { geolocation: { getCurrentPosition(success) {
    locationCalls += 1;
    success({
      coords: {
        latitude: 35.6812 + locationCalls / 100,
        longitude: 139.7671 + locationCalls / 100,
      },
    });
  } } } : {};
  const context = vm.createContext({ window, document, navigator, Date: ClockDate });
  vm.runInContext(config, context);
  if (oldConfig) window.StandbyConfig = {api:window.StandbyConfig.api,settingsKey:window.StandbyConfig.settingsKey};
  vm.runInContext(legacy, context);
  function respond(request, payload, status = 200) { request.status = status; request.responseText = JSON.stringify(payload); request.onload(); }
  return {
    element,
    requests,
    intervals,
    respond,
    locationCalls() { return locationCalls; },
    tick(date) {
      current = date;
      intervals.find(x => x.ms === 1000).fn();
    },
    runInterval(ms, date = current) {
      current = date;
      intervals.find(x => x.ms === ms).fn();
    },
  };
}
test("legacy current date and traditional time match the modern formatter", () => {
  const when = new Date(2026, 8, 7, 13, 5, 9);
  const state = legacyPage({ when, blockedStorage: true });
  assert.equal(state.element("hour").textContent, "13");
  assert.equal(state.element("minute").textContent, "05");
  assert.equal(state.element("wareki-line1").textContent, formatDate(when, { yearSystem: "wareki", characterStyle: "new" }).line1Text);
  assert.equal(state.element("seikoku").textContent, getSeikoku(13));
  assert.equal(state.element("jishin").textContent, getJishin(13, 5));
  assert.equal(state.element("wareki-line2").textContent, "長月七日 月");
});
test("legacy and modern formatters agree across calendar and time boundaries", () => {
  const cases = [
    new Date(2019, 4, 1, 0, 0, 0),
    new Date(2026, 0, 31, 5, 59, 0),
    new Date(2026, 1, 3, 6, 0, 0),
    new Date(2026, 8, 30, 11, 59, 0),
    new Date(2026, 9, 1, 12, 0, 0),
    new Date(2026, 11, 31, 23, 59, 0),
  ];

  for (const when of cases) {
    const state = legacyPage({ when, blockedStorage: true });
    const expectedDate = formatDate(when, { yearSystem: "wareki", characterStyle: "new" });
    assert.equal(state.element("wareki-line1").textContent, expectedDate.line1Text);
    assert.equal(
      state.element("wareki-line2").textContent,
      expectedDate.line2Html
        .replace(/<span[^>]*>/g, " ")
        .replace(/<\/span>/g, ""),
    );
    assert.equal(state.element("seikoku").textContent, getSeikoku(when.getHours()));
    assert.equal(state.element("jishin").textContent, getJishin(when.getHours(), when.getMinutes()));
  }
});
test("shared URL options override stored settings in the legacy page", () => {
  const state = legacyPage({ search: "?hour=12&sec=0&cal=western&weather=0&moon=0&rokuyo=0&bg=112233&text=abcdef&clock=123456",
    storage: JSON.stringify({ clock: { showSeconds: true }, colors: { background: "#ffffff" } }) });
  assert.equal(state.element("hour").textContent, "01");
  assert.equal(state.element("wareki-line1").textContent, "2026年");
  assert.equal(state.element("seconds").style.display, "none");
  assert.equal(state.element("body").style.backgroundColor, "#112233");
  assert.equal(state.element("body").style.color, "#abcdef");
  assert.equal(state.element(".clock-block").style.color, "#123456");
  assert.equal(state.requests.length, 1); // Time sync only; hidden APIs do not run.
});
test("API failures leave the legacy clock running; good responses fill supplemental fields", () => {
  const state = legacyPage({ locate: true });
  const rokuyo = state.requests.find(x => x.url.includes("calendar/rokuyo"));
  const weather = state.requests.find(x => x.url.includes("api.kinotch.workers.dev/v1/weather"));
  const moon = state.requests.find(x => x.url.includes("astronomy/moon"));
  state.respond(rokuyo, [{ rokuyo: "友引" }]);
  state.respond(weather, { temp: 24.4, weather: "Rain" });
  state.respond(moon, { result: [{ age: 15 }] });
  assert.equal(state.element("rokuyo").textContent, "友引");
  assert.equal(state.element("weather").textContent, "🌧24℃");
  assert.equal(state.element("moon").textContent, "🌕");
  state.respond(weather, { error: "offline" }, 503);
  state.tick(new Date(2026, 8, 7, 13, 5, 10));
  assert.equal(state.element("seconds").textContent, ":10");
});
test("legacy API requests use canonical time and weather URL boundaries", () => {
  const state = legacyPage({ locate: true });
  const time = state.requests.find(x => x.url.includes("/v1/time"));
  const weather = state.requests.find(x => x.url.includes("/v1/weather"));
  assert.equal(time.url, "https://api.kinotch.workers.dev/v1/time");
  const weatherUrl = new URL(weather.url);
  assert.equal(weatherUrl.pathname, "/v1/weather");
  assert.equal(weatherUrl.search, "?lat=35.6912&lon=139.7771");
});

test("legacy location refresh reacquires coordinates after the freshness window", () => {
  const start = new Date(2026, 8, 7, 13, 5, 9);
  const state = legacyPage({ locate: true, when: start });
  assert.equal(state.locationCalls(), 1);

  state.runInterval(900000, new Date(start.getTime() + 15 * 60 * 1000));
  assert.equal(state.locationCalls(), 2);

  const weatherRequests = state.requests.filter((request) =>
    request.url.includes("/v1/weather"),
  );
  assert.equal(weatherRequests.length, 2);
  assert.match(weatherRequests.at(-1).url, /lat=35\.7012&lon=139\.7871/);
});
test("midnight replaces yesterday's rokuyo and ignores late stale responses", () => {
  const state = legacyPage({ when: new Date(2026, 8, 7, 23, 59, 59) });
  const yesterday = state.requests.find(x => x.url.includes("calendar/rokuyo"));
  state.tick(new Date(2026, 8, 8, 0, 0, 0));
  state.respond(yesterday, [{ rokuyo: "昨日" }]);
  assert.equal(state.element("rokuyo").textContent, "未取得");
  assert.match(state.requests.at(-1).url, /date=2026-09-08/);
});
test("modern rokuyo request fence ignores a late previous-day response", async () => {
  let currentDayKey = "2026-8-7";
  const fence = createLatestRequestFence(() => currentDayKey);
  const commits = [];

  function deferred() {
    let resolve;
    const promise = new Promise((next) => {
      resolve = next;
    });
    return { promise, resolve };
  }

  async function guardedCommit(source, dayKey) {
    const request = fence.begin(dayKey);
    const value = await source.promise;
    if (request.isCurrent()) {
      commits.push(value);
    }
  }

  const yesterday = deferred();
  const today = deferred();
  const yesterdayTask = guardedCommit(yesterday, "2026-8-7");

  currentDayKey = "2026-8-8";
  const todayTask = guardedCommit(today, "2026-8-8");

  today.resolve("今日");
  await todayTask;
  yesterday.resolve("昨日");
  await yesterdayTask;

  assert.deepEqual(commits, ["今日"]);
});

test("legacy return link keeps options but clears forced legacy", () => {
  const state = legacyPage({ search: "?mode=legacy&sec=0" });
  assert.equal(state.element("automatic-mode").href, "../?sec=0#clock");
});
test("normal entry is gated and PWA precaches both branches", async () => {
  const html = await read("index.html");
  assert.match(html, /src="\.\/bootstrap.js"><\/script>/);
  assert.doesNotMatch(html, /type="module" src="\.\/app.mjs"/);
  const worker = await read("service-worker.js");
  for (const file of ["bootstrap.js", "modern-entry.mjs", "shared/config.js", "legacy/clock.js", "legacy/style.css", "legacy/index.html", "vendor/text-transform.mjs", "assets/vendor/iro.min.js", "assets/settings-trigger.png", "DSEG7Modern-Regular.woff2"]) assert.ok(worker.includes(file));
  assert.doesNotMatch(worker, /digital-7\.ttf/);
});

test("modern kanji conversion adopts the API map and keeps local fallback", async () => {
  const canonicalText = KANJI_VARIANT_PAIRS.map(([, legacyCharacter]) => legacyCharacter).join("");
  let requestedUrl;
  const service = createKanjiConversionService(async (url, init) => {
    requestedUrl = url;
    assert.equal(init.method, "POST");
    const request = JSON.parse(init.body);
    assert.deepEqual(request.profile, [
      "legacy-kanji",
      "general-character-replacements",
    ]);
    return {
      ok: true,
      status: 200,
      async json() {
        return { text: canonicalText };
      },
    };
  }, "https://api.example.test");

  assert.equal(service.convertNewToOld("亜仏"), "亞佛");
  assert.equal(await service.initialize(), true);
  assert.equal(requestedUrl, "https://api.example.test/v1/transform");
  assert.equal(service.convertNewToOld("国と亀"), "國と龜");

  const offlineService = createKanjiConversionService(
    async () => {
      throw new Error("offline");
    },
    "https://api.example.test",
  );
  assert.equal(await offlineService.initialize(), false);
  assert.equal(offlineService.convertNewToOld("学校"), "學校");
});

test("kanji conversion rejects an incompatible canonical probe and keeps local fallback", async () => {
  const incompatibleText = KANJI_VARIANT_PAIRS.map(([, legacyCharacter]) => legacyCharacter).join("").replace("氣", "気");
  const service = createKanjiConversionService(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      text: incompatibleText,
    }),
  }), "https://api.example.test");

  assert.equal(await service.initialize(), false);
  assert.equal(service.convertNewToOld("国亀気旧暦体"), "國龜氣舊曆體");
});

test("legacy time and weather use the same finite-number response contract", () => {
  const when = new Date(2026, 8, 7, 13, 5, 9);
  const state = legacyPage({ when, locate:true });
  const time = state.requests.find(x => x.url.includes("/v1/time"));
  const weather = state.requests.find(x => x.url.includes("/v1/weather"));
  state.respond(time, {serverTime: when.getTime() + 3600000});
  state.respond(weather, {temp:0,weather:"Clear"});
  assert.equal(state.element("hour").textContent, "14");
  assert.equal(state.element("weather").textContent, "☀0℃");
  for (const value of [null, "", false, "21C", []]) {
    state.respond(time, {serverTime:value});
    state.respond(weather, {temp:value,weather:"Rain"});
    assert.equal(state.element("hour").textContent, "14");
    assert.equal(state.element("weather").textContent, "☀0℃");
  }
  state.respond(time, {});
  state.respond(time, {serverTime:1e20});
  state.respond(time, 0);
  state.respond(weather, null);
  state.respond(weather, 0);
  assert.equal(state.element("hour").textContent, "14");
  assert.equal(state.element("weather").textContent, "☀0℃");
  assert.match(state.element("api-status").textContent, /前回同期値.*前回値/);
  state.respond(time, {serverTime:String(when.getTime())});
  state.respond(weather, {temp:"12.6",weather:"Rain"});
  assert.equal(state.element("hour").textContent, "13");
  assert.equal(state.element("weather").textContent, "🌧13℃");
  assert.equal(state.element("api-status").textContent, "");
  state.tick(new Date(when.getTime()+1000));
  assert.equal(state.element("seconds").textContent, ":10");
  state.runInterval(900000,new Date(when.getTime()+900000));
  const next = state.requests.filter(x=>x.url.includes("/v1/weather")).at(-1);
  state.respond(next,{temp:null});
  // Test harness shifts both coordinates by ~0.01 degrees; use a distant
  // location through successive refreshes rather than assume float equality.
  state.runInterval(900000,new Date(when.getTime()+1800000));
  state.respond(state.requests.filter(x=>x.url.includes("/v1/weather")).at(-1),{temp:null});
  assert.equal(state.element("weather").textContent,"⛅--℃");
});

test("older cached shared config leaves legacy clock running",()=>{
  const state=legacyPage({oldConfig:true,locate:true});
  state.respond(state.requests.find(x=>x.url.includes("/v1/time")),{serverTime:null});
  state.respond(state.requests.find(x=>x.url.includes("/v1/weather")),{temp:null});
  state.tick(new Date(2026,8,7,13,5,10));
  assert.equal(state.element("hour").textContent,"13");
  assert.equal(state.element("seconds").textContent,":10");
});
