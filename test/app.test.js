// The dashboard itself (app/app.js) with a small stand-in page: night mode, the Devices panel and
// everything that could light up a dark screen. The real helpers.js, config.js, usage.js,
// calendar.js and countdown.js; stand-ins for the page, the clock, the helper, Music and Devices.
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm");
const read = f => fs.readFileSync(path.join(__dirname, "..", "app", f), "utf8");
const FILES = ["config.js", "helpers.js", "calendar.js", "countdown.js", "usage.js", "app.js"].map(f => new vm.Script(read(f), { filename: f }));
const K = { OK: 13, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, BACK: 461, RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406, FIVE: 53 };
const NIGHT = "teledash.night";

function Element() {
  const cls = new Set();
  this.style = {}; this.childNodes = []; this.on = {}; this.className = ""; this.textContent = "";
  this.classList = { add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) };
  Object.defineProperty(this, "innerHTML", { get: () => "", set: () => { this.childNodes = []; } });
}
Element.prototype.appendChild = function (c) { this.childNodes.push(c); c.parentNode = this; };
Element.prototype.addEventListener = function (n, f) { (this.on[n] = this.on[n] || []).push(f); };

// opts: { at: Date, storage: {}, params: launch parameters, settings: over the defaults }
function start(opts) {
  opts = opts || {};
  const t = { now: +(opts.at || new Date(2026, 10, 16, 14, 0)), storage: opts.storage || {}, night: [], bg: [], opened: [], devKeys: [], musicKeys: [], launched: [], calls: [] };
  let timers = [], ids = 0;
  const add = (fn, ms, every) => { timers.push({ id: ++ids, at: t.now + (+ms || 0), fn, every }); return ids; };
  const clear = id => { timers = timers.filter(x => x.id !== id); };
  // Moves the clock on, running whatever falls due, in order.
  t.pass = ms => {
    const end = t.now + ms;
    for (;;) {
      const due = timers.filter(x => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      t.now = Math.max(t.now, due.at);
      if (due.every) due.at += due.every; else clear(due.id);
      due.fn();
    }
    t.now = end;
  };
  t.until = d => t.pass(+d - t.now);
  class Clock extends Date { constructor(...a) { if (a.length) super(...a); else super(t.now); } static now() { return t.now; } }

  const byId = {}, listeners = {}, body = new Element();
  const doc = { body, hidden: false, documentElement: new Element(), createElement: () => new Element(),
    getElementById: id => byId[id] || (byId[id] = new Element()),
    addEventListener: (n, f, capture) => { (listeners[n] = listeners[n] || [])[capture ? "unshift" : "push"](f); } };
  t.fire = (name, props) => {
    const e = Object.assign({ preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }, props);
    (listeners[name] || []).forEach(f => { if (!e.stopped) f(e); });
    return e;
  };
  t.key = (k, repeat) => t.fire("keydown", { keyCode: k, repeat: !!repeat });
  t.hide = h => { doc.hidden = h; t.fire("visibilitychange"); };
  t.click = el => { const e = t.fire("click"); if (!e.stopped && el) (el.on.click || []).forEach(f => f(e)); return e; };
  t.tiles = () => byId.grid.childNodes;
  t.tile = name => t.tiles().filter(x => x.textContent === name)[0];
  t.focus = () => t.tiles().findIndex(x => x.classList.contains("focus"));
  t.is = c => body.classList.contains(c);
  t.dark = () => t.is("night") && t.is("idle") && !t.is("brief") && !t.is("music") && !t.is("setup") && t.bg[t.bg.length - 1] === true;
  t.dashboard = () => !["night", "idle", "brief", "music", "setup"].some(t.is);

  const Devices = t.devices = { demo: false, up: null, isOpen: () => !!Devices.up,
    open: o => { assert.ok(!Devices.up, "opened twice"); Devices.up = o; t.opened.push(o); },
    close: why => { const o = Devices.up; if (!o) return; Devices.up = null; t.closed = why; o.onClose(why); },
    exit: () => { const o = Devices.up; Devices.up = null; o.onExitNight(); },
    key: (k, rep) => { t.devKeys.push([k, rep]); if (k === K.BACK) Devices.close("back"); } };
  const Music = t.music = { demo: false, up: false, sounding: false, isOpen: () => Music.up, playing: () => Music.up && Music.sounding,
    init: h => { Music.hooks = h; }, key: k => { t.musicKeys.push(k); },
    open: () => { Music.up = true; body.classList.add("music"); },
    close: () => { Music.up = false; body.classList.remove("music"); Music.hooks.onClose(); } };
  const Settings = { night: (on, cb) => { t.night.push(on); t.calls.push("night"); if (cb) cb(t.helperDown ? null : { night: on, changed: true }); }, serviceUp: () => !!t.up, usage: cb => cb(""), calendar() {}, feed() {}, refresh() {},
    pair: cb => { t.pair = cb; }, start: (change, status, key) => { t.calls.push("start"); t.change = change; t.status = up => { t.up = up; status(up); }; } };
  function Bridge() {}
  Bridge.prototype.call = function (uri, p) {
    if (/launch$/.test(uri)) t.launched.push(JSON.parse(p).id);
    if (/listApps$/.test(uri) && opts.installed) this.onservicecallback(JSON.stringify({ apps: opts.installed }));
    if (/exec$/.test(uri) && /running-version/.test(p)) t.root = () => this.onservicecallback(JSON.stringify({ returnValue: true, stdoutString: ":ok\n" }));
  };
  function Xhr() {}
  Xhr.prototype = { open(m, u) { this.url = u; }, abort() {},
    send() { if (this.url === "appinfo.json") { this.responseText = '{"version":"1.0.0"}'; this.onload(); } } };
  const box = { console, Date: Clock, document: doc, Settings, Devices, Music, Player: { start: h => { t.player = h; } }, WebOSServiceBridge: Bridge, XMLHttpRequest: Xhr,
    PalmSystem: { launchParams: opts.params ? JSON.stringify(opts.params) : "" }, CSS: { supports: () => true }, location: { search: "" }, navigator: {},
    localStorage: { getItem: k => k in t.storage ? t.storage[k] : null, setItem: (k, v) => { t.storage[k] = String(v); }, removeItem: k => { delete t.storage[k]; } },
    setWeatherBackground() {}, setWeatherBackgroundPaused: p => { t.bg.push(p); }, addEventListener() {},
    setTimeout: (f, ms) => add(f, ms), setInterval: (f, ms) => add(f, ms, ms), clearTimeout: clear, clearInterval: clear };
  box.window = box;
  vm.createContext(box);
  FILES[0].runInContext(box);
  FILES[1].runInContext(box);
  t.set = s => { box.CONFIG = box.Helpers.merge(box.DEFAULTS, vm.runInContext("JSON.parse", box)(JSON.stringify(s))); };
  t.on = { homeAssistant: { tile: true }, music: { tile: true }, market: { show: false } };
  t.set(opts.settings || t.on);
  FILES.slice(2).forEach(f => f.runInContext(box));
  t.relaunch = p => t.fire("webOSRelaunch", { detail: p });
  return t;
}
const MIN = 60000, EVENING = new Date(2026, 10, 16, 23, 0), MORNING = new Date(2026, 10, 17, 6, 30);
// In night mode, by the red key at 23:00.
function asleep(opts) {
  const t = start(Object.assign({ at: EVENING }, opts));
  t.key(K.RED);
  assert.ok(t.dark());
  t.night.length = 0;
  return t;
}
let t;

// An ordinary start undoes a dimmed picture, after Settings.start so that it waits for the key.
t = start();
assert.ok(t.dashboard()); assert.deepStrictEqual(t.night, [false]); assert.deepStrictEqual(t.calls, ["start", "night"]);
assert.deepStrictEqual(t.tiles().map(x => x.textContent), ["HDMI 1", "Music", "Devices", "Set up", "Morning brief", "Night", "All apps"]);
t = start({ settings: { homeAssistant: { tile: false } } });
assert.strictEqual(t.tile("Devices"), undefined);
t.key(K.FIVE); assert.strictEqual(t.opened.length, 0, "5 does nothing while the tile is off");
// More tiles than fit: every fixed tile is kept.
t = start({ settings: { homeAssistant: { tile: true }, music: { tile: true }, apps: Array.from({ length: 40 }, (x, i) => ({ id: "example.a" + i, title: "A" + i })) } });
assert.strictEqual(t.tiles().length, 28);
["Music", "Devices", "Set up", "Morning brief", "Night", "All apps"].forEach(n => assert.ok(t.tile(n), n));
t = start({ installed: Array.from({ length: 40 }, (x, i) => ({ id: "example.a" + i, title: "A" + i })) });
assert.strictEqual(t.tiles().length, 28);
["HDMI 1", "Music", "Devices", "Set up", "Morning brief", "Night", "All apps"].forEach(n => assert.ok(t.tile(n), n));

// The Devices panel by day: tile, key 5, and from standby and the brief.
t = start();
t.click(t.tile("Devices"));
assert.strictEqual(t.opened.length, 1); assert.strictEqual(t.opened[0].night, false); assert.strictEqual(t.opened[0].configured, true);
t.key(K.DOWN); t.key(K.DOWN, true); t.key(K.RED);
assert.deepStrictEqual(t.devKeys, [[K.DOWN, false], [K.DOWN, true], [K.RED, false]]); assert.ok(!t.is("night"));
[[["idle"], 125000], [["brief"], 0]].forEach(([mode, ms]) => {
  t = start();
  if (ms) t.pass(ms); else t.key(K.GREEN);
  assert.ok(t.is(mode[0]));
  t.key(K.FIVE);
  assert.ok(t.dashboard() && t.devices.isOpen(), mode[0]);
  t.key(K.DOWN, true); assert.strictEqual(t.devKeys.length, 0, "the rest of the opening press goes nowhere");
});
t = start(); t.key(K.YELLOW); t.key(K.FIVE); assert.strictEqual(t.opened.length, 0); assert.deepStrictEqual(t.musicKeys, [K.FIVE]);
t = start(); t.key(K.BLUE); assert.ok(t.is("setup")); t.key(K.FIVE); assert.strictEqual(t.opened.length, 0);
// After each way of closing, the idle countdown starts afresh.
[() => t.key(K.BACK), () => { t.devices.close("timeout"); }, () => { t.hide(true); assert.strictEqual(t.closed, "app"); t.hide(false); }].forEach(shut => {
  t = start(); t.key(K.FIVE); t.pass(60000); shut();
  assert.ok(!t.devices.isOpen() && t.dashboard());
  t.pass(119000); assert.ok(!t.is("idle")); t.pass(2000); assert.ok(t.is("idle"));
});
// Keys in the panel hold standby off; without any, it is closed first.
t = start(); t.key(K.FIVE); for (let i = 0; i < 5; i++) { t.pass(100000); t.key(K.DOWN); }
assert.ok(t.devices.isOpen()); t.pass(121000); assert.ok(!t.devices.isOpen() && t.is("idle")); assert.strictEqual(t.closed, "app");
// At night the panel's place is taken by the dark clock, not by a bright panel over it.
t = start({ at: EVENING }); t.key(K.FIVE); t.pass(121000); assert.ok(t.dark() && !t.devices.isOpen());
t = start(); t.key(K.FIVE); t.relaunch({ night: true }); t.pass(5000); assert.ok(t.dark() && !t.devices.isOpen());
t = start(); t.key(K.FIVE); t.set({}); t.change(); assert.ok(!t.devices.isOpen(), "signed out of Home Assistant");

// A held button is one press: OK does not wake standby and then open a tile, nor open one twice.
t = start(); t.pass(125000);
t.key(K.OK); for (let i = 0; i < 9; i++) t.key(K.OK, true);
assert.ok(t.dashboard()); assert.strictEqual(t.launched.length, 0);
t.key(K.OK); t.key(K.OK, true); assert.deepStrictEqual(t.launched, ["com.webos.app.hdmi1"]);
t = start(); t.pass(125000); t.key(K.RIGHT); t.key(K.RIGHT, true); assert.strictEqual(t.focus(), 0);
t.key(K.RIGHT); t.key(K.RIGHT, true); assert.strictEqual(t.focus(), 2, "arrows still repeat on the dashboard");

// Night mode: no key ends it; each only opens the menu.
[K.OK, K.LEFT, K.UP, K.BACK, K.RED, K.GREEN, K.YELLOW, K.BLUE, K.FIVE, 48, 415, 27, 999].forEach(k => {
  t = asleep();
  assert.ok(t.key(k).prevented);
  assert.ok(t.dark() && t.devices.isOpen(), "key " + k); assert.strictEqual(t.opened[0].night, true);
  for (let i = 0; i < 5; i++) t.key(k, true);
  assert.deepStrictEqual(t.devKeys, [], "the press that opened the menu does nothing in it");
  t.key(K.DOWN); assert.deepStrictEqual(t.devKeys, [[K.DOWN, false]]);
  t.key(K.BACK); assert.ok(t.dark() && !t.devices.isOpen());
  t.key(K.BACK, true); assert.ok(!t.devices.isOpen(), "a held key never opens it");
  t.key(k); t.devices.close("timeout"); assert.ok(t.dark());
  t.pass(60 * MIN); assert.ok(t.dark());
  assert.deepStrictEqual(t.night, []); assert.deepStrictEqual(t.launched, []);
});
// Not signed in to Home Assistant: the menu still opens, for its way out.
t = asleep({ settings: {} }); t.key(K.OK); assert.strictEqual(t.opened[0].configured, false);
// A click opens it as well and touches nothing else, even when the same press also came as a button.
t = asleep(); assert.ok(t.click(t.tile("HDMI 1")).stopped);
assert.ok(t.dark() && t.devices.isOpen()); assert.deepStrictEqual(t.launched, []);
t.pass(500); assert.ok(!t.click().stopped, "later clicks reach the menu");
t = asleep(); t.key(K.OK); assert.ok(t.click().stopped); assert.strictEqual(t.opened.length, 1);

// "Exit dark mode": the dashboard, the picture back, and the countdown running.
t = asleep(); t.key(K.OK); t.devices.exit();
assert.ok(t.dashboard()); assert.deepStrictEqual(t.night, [false]); assert.ok(!(NIGHT in t.storage));
assert.strictEqual(t.bg[t.bg.length - 1], false);
t.key(K.OK, true); assert.deepStrictEqual(t.launched, []);
t.pass(121000); assert.ok(t.dark()); assert.deepStrictEqual(t.night, [false, true]);
// ... also soon after the launch that started it.
t = start({ at: EVENING, params: { night: true } }); t.pass(400); assert.ok(t.dark());
t.click(); t.devices.exit(); t.pass(5000); assert.ok(t.dashboard());

// The scheduled end closes the menu first, then the brief; at 07:00 without one, plain standby.
t = asleep(); t.until(new Date(+MORNING - 1000)); t.key(K.OK); assert.ok(t.dark());
t.pass(MIN); assert.ok(!t.devices.isOpen() && t.is("brief") && !t.is("night")); assert.deepStrictEqual(t.night, [false]); assert.ok(!(NIGHT in t.storage));
t = asleep({ settings: { morning: { weekdays: null } } }); t.until(new Date(2026, 10, 17, 6, 59)); assert.ok(t.dark());
t.pass(2 * MIN); assert.ok(t.is("idle") && !t.is("night"));
// Launch parameters.
t = asleep(); t.key(K.OK); t.relaunch({ brief: true }); t.pass(400);
assert.ok(t.is("brief") && !t.is("night") && !t.is("idle") && !t.devices.isOpen()); assert.deepStrictEqual(t.night, [false]);
t = asleep(); t.key(K.OK); t.relaunch({ music: true }); t.pass(400);
assert.ok(t.music.isOpen() && !t.is("night") && !t.is("idle") && !t.devices.isOpen()); assert.deepStrictEqual(t.night, [false]);
[{}, { idle: true }, { night: true }].forEach(p => { t = asleep(); t.relaunch(p); t.pass(5000); assert.ok(t.dark()); assert.deepStrictEqual(t.night, []); });

// Nothing else lights it up.
const quiet = {
  "the pointer moves": () => t.fire("mousemove"),
  "the app goes away and comes back": () => { t.hide(true); t.pass(5 * MIN); t.hide(false); },
  "the app goes away with the menu open": () => { t.key(K.OK); t.hide(true); assert.ok(!t.devices.isOpen()); t.hide(false); },
  "the settings change": () => { t.set({ rev: 2, idleSeconds: 5, homeAssistant: { tile: true } }); t.change(); t.pass(MIN); },
  "the helper stops and starts": () => { t.status(false); t.status(true); t.pass(MIN); },
  "music starts on this TV": () => { t.status(true); assert.ok(t.player); t.player.onPlay(); },
  "the install question comes up": () => t.root(),
  "the launch check comes back while the menu is open": () => { t.key(K.OK); t.root(); }
};
Object.keys(quiet).forEach(name => {
  t = asleep(); quiet[name](); assert.ok(t.dark(), name); assert.deepStrictEqual(t.night, [], name); assert.ok(!t.music.isOpen(), name);
});
// The install question waits for the owner to be up.
t = asleep(); t.root(); t.key(K.OK); t.devices.exit(); assert.ok(t.is("setup"));
// Views that are open when it starts are gone: nothing bright, and no keys to them.
t = start({ at: EVENING }); t.key(K.YELLOW); t.music.sounding = true; t.relaunch({ night: true }); t.pass(5000);
assert.ok(t.dark() && !t.music.isOpen()); t.key(K.OK); assert.deepStrictEqual(t.musicKeys, []); assert.ok(t.devices.isOpen());
t = start({ at: EVENING }); t.key(K.YELLOW); t.pass(121000); assert.ok(t.dark() && !t.music.isOpen(), "paused music, left alone");
t = start({ at: EVENING }); t.key(K.BLUE); t.relaunch({ night: true }); t.pass(5000); assert.ok(t.dark());
t.pair({ url: "http://192.168.1.50:8770/s/EXAMPLE1", code: "EXAMPLE1" }); assert.ok(t.dark(), "a late setup code");
// Standby becomes night mode when night hours start.
t = start({ at: new Date(2026, 10, 16, 21, 50) }); t.pass(5 * MIN); assert.ok(t.is("idle") && !t.is("night"));
t.pass(7 * MIN); assert.ok(t.dark()); assert.deepStrictEqual(t.night, [false, true]);
// Another app in front at night: its picture is never dimmed; the countdown restarts on return.
t = start({ at: EVENING }); t.hide(true); t.pass(10 * MIN); assert.ok(!t.is("night")); assert.deepStrictEqual(t.night, [false]);
t.hide(false); assert.ok(!t.is("idle")); t.pass(121000); assert.ok(t.dark());
// The helper is away when dark mode ends: asked again each minute and when it is back, then no more.
t = asleep(); t.helperDown = true; t.key(K.OK); t.devices.exit(); assert.deepStrictEqual(t.night, [false]);
t.pass(MIN); assert.deepStrictEqual(t.night, [false, false]);
t.helperDown = false; t.status(true); assert.deepStrictEqual(t.night, [false, false, false]);
t.pass(MIN); assert.deepStrictEqual(t.night.slice(3), [true], "only the next dark mode (idle at 11 pm)");
// By day, music starting here still opens the Music view, in place of the panel.
t = start(); t.status(true); t.key(K.FIVE); t.player.onPlay(); assert.ok(t.music.isOpen() && !t.devices.isOpen());

// Restarted during night mode: straight back, with the same end, and the picture never put back.
t = asleep(); assert.strictEqual(JSON.parse(t.storage[NIGHT]), +MORNING);
let kept = t.storage;
t = start({ at: new Date(2026, 10, 17, 3, 0), storage: Object.assign({}, kept) });
assert.ok(t.dark()); assert.deepStrictEqual(t.night, [true]); assert.deepStrictEqual(t.calls, ["start", "night"]);
t.pass(5000); assert.ok(t.dark()); assert.strictEqual(JSON.parse(t.storage[NIGHT]), +MORNING);
t.until(new Date(+MORNING + MIN)); assert.ok(t.is("brief") && !t.is("night")); assert.deepStrictEqual(t.night, [true, false]);
t = start({ at: new Date(2026, 10, 17, 3, 0), storage: { [NIGHT]: String(+new Date(2026, 10, 17, 5, 0)) } });
t.until(new Date(2026, 10, 17, 4, 59)); assert.ok(t.dark());
t.pass(500); assert.strictEqual(JSON.parse(t.storage[NIGHT]), +new Date(2026, 10, 17, 5, 0), "the saved end, not a new one");
// Restarted after it was due to end, or into the brief or the music: an ordinary start.
[[new Date(2026, 10, 17, 12, 0)], [new Date(2026, 10, 17, 3, 0), { brief: true }], [new Date(2026, 10, 17, 3, 0), { music: true }]].forEach(([at, params]) => {
  t = start({ at, params, storage: Object.assign({}, kept) });
  assert.ok(!t.is("night")); assert.deepStrictEqual(t.night, [false]); assert.ok(!(NIGHT in t.storage));
  t.pass(400); assert.ok(!t.is("night"));
  if (params) assert.ok(params.brief ? t.is("brief") : t.music.isOpen());
});
console.log("app checks passed");
