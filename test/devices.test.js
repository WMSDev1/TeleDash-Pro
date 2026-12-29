// Tests for the Devices panel (app/devices.js): pure helpers, state machine, timers,
// optimistic updates, rollback, stale reads, auto-close, and DOM creation on first open.
"use strict";
const assert = require("assert");

// ---- fake clock & timers ----
let now = 100000;
let nextId = 1;
const timers = new Map();

const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const realDateNow = Date.now;

global.setTimeout = (fn, ms) => {
  const id = nextId++;
  timers.set(id, { id, fn, at: now + Math.max(0, +ms || 0) });
  return id;
};
global.clearTimeout = (id) => {
  timers.delete(id);
};
Date.now = () => now;

function advance(ms) {
  const target = now + ms;
  while (true) {
    let earliest = null;
    for (const t of timers.values()) {
      if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
        earliest = t;
      }
    }
    if (!earliest) break;
    timers.delete(earliest.id);
    now = earliest.at;
    earliest.fn();
  }
  now = target;
}

// ---- fake Settings ----
let readQueue = [];
let cmdQueue = [];
let reads = [];
let cmds = [];

global.Settings = {
  devices(cb) {
    const entry = { cb };
    reads.push(entry);
    if (readQueue.length) {
      const next = readQueue.shift();
      if (next !== "defer") cb(next.data, next.status);
    }
  },
  devicesDo(body, cb) {
    const entry = { body, cb };
    cmds.push(entry);
    if (cmdQueue.length) {
      const next = cmdQueue.shift();
      if (next !== "defer") cb(next.data, next.status);
    }
  }
};

// Track whether requiring app/devices.js touches document.
let domTouchedAtLoad = false;
global.document = {
  getElementById() { domTouchedAtLoad = true; return null; },
  createElement() { domTouchedAtLoad = true; return {}; },
  body: { appendChild() { domTouchedAtLoad = true; } }
};

const Devices = require("../app/devices.js");
const T = Devices._test;
const K = T.K;

assert.strictEqual(domTouchedAtLoad, false, "loading app/devices.js must not touch the DOM");

// Replace document with a lightweight fake DOM to verify #devices creation on first open.
function makeEl(tag) {
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    id: "",
    className: "",
    style: {},
    children: [],
    listeners: {},
    _text: "",
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v == null ? "" : v); if (this._text === "") this.children = []; },
    appendChild(c) { this.children.push(c); return c; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); }
    }
  };
  return el;
}
let createdRoot = null;
global.document = {
  getElementById(id) { return id === "devices" ? createdRoot : null; },
  createElement(tag) { return makeEl(tag); },
  body: { appendChild(el) { if (el.id === "devices") createdRoot = el; } }
};

function resetEnv() {
  if (Devices.isOpen()) Devices.close("app");
  timers.clear();
  readQueue = [];
  cmdQueue = [];
  reads = [];
  cmds = [];
  now = 100000;
}

const sampleDevices = () => [
  { id: "light.lamp_a", name: "Lamp A", room: "Living room", kind: "light", state: "on", dimmable: true, brightness: 60 },
  { id: "switch.fan", name: "Fan", room: "Living room", kind: "switch", state: "off", dimmable: false, brightness: null },
  { id: "light.lamp_b", name: "Lamp B", room: "Bedroom", kind: "light", state: "off", dimmable: true, brightness: null },
  { id: "light.dead", name: "Dead lamp", room: "Bedroom", kind: "light", state: "unavailable", dimmable: true, brightness: null },
  { id: "switch.gone", name: "Gone plug", room: "", kind: "switch", state: "missing", dimmable: false, brightness: null }
];

// ============================================================
// 1. Pure functions: row building & headings
// ============================================================
{
  const list = [
    { id: "a", name: "Lamp A", room: "Living room" },
    { id: "b", name: "Plug B", room: "" },
    { id: "c", name: "Lamp C", room: "Bedroom" },
    { id: "d", name: "Lamp D", room: "Living room" }
  ];
  const rows = T.buildRows(list, false);
  assert.deepStrictEqual(
    rows.map(r => r.type === "heading" ? "#" + r.title : r.id),
    ["#Living room", "a", "d", "#Bedroom", "c", "#Other", "b"]
  );

  // No device has a room -> no headings at all.
  const noRoom = [
    { id: "x", name: "Lamp X", room: "" },
    { id: "y", name: "Lamp Y", room: "" }
  ];
  assert.deepStrictEqual(T.buildRows(noRoom, false).map(r => r.type + ":" + r.id), ["device:x", "device:y"]);

  // Night mode appends Exit dark mode row.
  const nightRows = T.buildRows(noRoom, true);
  assert.strictEqual(nightRows[nightRows.length - 1].type, "exit");
  assert.strictEqual(nightRows[nightRows.length - 1].title, "Exit dark mode");

  // Night mode with no devices -> only Exit dark mode.
  const nightOnly = T.buildRows([], true);
  assert.strictEqual(nightOnly.length, 1);
  assert.strictEqual(nightOnly[0].type, "exit");
}

// ============================================================
// 2. Pure functions: selection skipping headings & stopping at ends
// ============================================================
{
  const rows = T.buildRows([
    { id: "a", name: "Lamp A", room: "Living room" },
    { id: "b", name: "Lamp B", room: "Bedroom" }
  ], true);
  // [0: #Living room, 1: a, 2: #Bedroom, 3: b, 4: exit]
  assert.strictEqual(T.moveSelection(rows, -1, 1), 1, "down from no selection picks first device");
  assert.strictEqual(T.moveSelection(rows, -1, -1), 1, "up from no selection picks first device");
  assert.strictEqual(T.moveSelection(rows, 1, -1), 1, "stops at top (does not land on heading)");
  assert.strictEqual(T.moveSelection(rows, 1, 1), 3, "skips Bedroom heading going down");
  assert.strictEqual(T.moveSelection(rows, 3, -1), 1, "skips Bedroom heading going up");
  assert.strictEqual(T.moveSelection(rows, 3, 1), 4, "moves to Exit row");
  assert.strictEqual(T.moveSelection(rows, 4, 1), 4, "stops at bottom");
  assert.strictEqual(T.moveSelection([], -1, 1), -1);
}

// ============================================================
// 3. Pure functions: dim steps, limits, switches, unavailable
// ============================================================
{
  const dimOn = b => ({ id: "light.a", kind: "light", dimmable: true, state: "on", brightness: b });
  const dimOff = { id: "light.a", kind: "light", dimmable: true, state: "off", brightness: null };
  const swOn = { id: "switch.s", kind: "switch", dimmable: false, state: "on", brightness: null };
  const nonDimLight = { id: "light.nd", kind: "light", dimmable: false, state: "on", brightness: null };
  const unavail = { id: "light.u", kind: "light", dimmable: true, state: "unavailable", brightness: null };
  const missing = { id: "light.m", kind: "light", dimmable: true, state: "missing", brightness: null };

  assert.strictEqual(T.nextBrightness(dimOn(50), 1), 60);
  assert.strictEqual(T.nextBrightness(dimOn(50), -1), 40);
  assert.strictEqual(T.nextBrightness(dimOn(95), 1), 100);
  assert.strictEqual(T.nextBrightness(dimOn(100), 1), 100);
  assert.strictEqual(T.nextBrightness(dimOn(15), -1), 10);
  assert.strictEqual(T.nextBrightness(dimOn(10), -1), 10);
  assert.strictEqual(T.nextBrightness(dimOff, 1), 10, "right on off dimmable light gives 10");
  assert.strictEqual(T.nextBrightness(dimOff, -1), null, "left on off dimmable light does nothing");
  assert.strictEqual(T.nextBrightness(swOn, 1), null, "right on switch does nothing");
  assert.strictEqual(T.nextBrightness(swOn, -1), null, "left on switch does nothing");
  assert.strictEqual(T.nextBrightness(nonDimLight, 1), null);
  assert.strictEqual(T.nextBrightness(unavail, 1), null);
  assert.strictEqual(T.nextBrightness(missing, 1), null);
}

// ============================================================
// 4. Pure functions: keyCommand & mergeDevices
// ============================================================
{
  const onRow = { type: "device", id: "light.a", device: { id: "light.a", kind: "light", dimmable: true, state: "on", brightness: 60 } };
  const offRow = { type: "device", id: "switch.b", device: { id: "switch.b", kind: "switch", dimmable: false, state: "off", brightness: null } };
  assert.deepStrictEqual(T.keyCommand(onRow, K.OK, false), { type: "cmd", body: { id: "light.a", do: "off" } });
  assert.deepStrictEqual(T.keyCommand(offRow, K.OK, false), { type: "cmd", body: { id: "switch.b", do: "on" } });
  assert.strictEqual(T.keyCommand(onRow, K.OK, true), null, "repeat ignored for OK");
  assert.strictEqual(T.keyCommand(onRow, K.BACK, true), null, "repeat ignored for Back");
  assert.deepStrictEqual(T.keyCommand(onRow, K.RIGHT, true), { type: "dim", body: { id: "light.a", do: "brightness", percent: 70 } }, "repeat counted for arrows");
  assert.strictEqual(T.keyCommand(null, K.OK, false), null);
  assert.strictEqual(T.keyCommand(null, K.LEFT, false), null);
  assert.strictEqual(T.keyCommand(null, K.RIGHT, false), null);

  const fresh = [
    { id: "a", name: "A", room: "", kind: "light", state: "off", dimmable: true, brightness: null },
    { id: "b", name: "B", room: "", kind: "light", state: "off", dimmable: true, brightness: null },
    { id: "c", name: "C", room: "", kind: "light", state: "off", dimmable: true, brightness: null }
  ];
  const pending = {
    a: { inFlight: true, answeredAt: 0, state: "on", brightness: 50 },
    b: { inFlight: false, answeredAt: 10000, state: "on", brightness: 70 },
    c: { inFlight: false, answeredAt: 8000, state: "on", brightness: 80 }
  };
  const merged = T.mergeDevices(fresh, pending, 11000);
  assert.strictEqual(merged[0].state, "on", "in-flight device kept");
  assert.strictEqual(merged[1].state, "on", "recently answered (< 1.5s) device kept");
  assert.strictEqual(merged[2].state, "off", "older answered (>= 1.5s) device updated");
}

// ============================================================
// 5. Day mode opens selecting first device, creates #devices DOM, OK sends on/off (never toggle)
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });
  assert.ok(createdRoot && createdRoot.id === "devices", "#devices created on first open");
  assert.strictEqual(Devices.isOpen(), true);
  assert.strictEqual(T.state().selected, 1, "day selects first device (index 1, skipping Living room heading)");
  assert.strictEqual(T.state().rows[1].id, "light.lamp_a");

  // OK on Lamp A (on) sends explicit "off"
  cmdQueue.push({ data: { ok: true }, status: 200 });
  Devices.key(K.OK, false);
  assert.strictEqual(cmds.length, 1);
  assert.deepStrictEqual(cmds[0].body, { id: "light.lamp_a", do: "off" });
  assert.strictEqual(T.state().devices[0].state, "off");

  // Repeat OK is ignored
  Devices.key(K.OK, true);
  assert.strictEqual(cmds.length, 1, "repeated OK sends nothing");

  // Move down to Fan (switch, off), OK sends "on", Left/Right send nothing
  Devices.key(K.DOWN, false);
  assert.strictEqual(T.state().rows[T.state().selected].id, "switch.fan");
  Devices.key(K.LEFT, false);
  Devices.key(K.RIGHT, false);
  assert.strictEqual(cmds.length, 1, "left/right on switch sends nothing");
  cmdQueue.push({ data: { ok: true }, status: 200 });
  Devices.key(K.OK, false);
  assert.deepStrictEqual(cmds[1].body, { id: "switch.fan", do: "on" });
}

// ============================================================
// 6. Night mode: opens with nothing selected; OK/Left/Right send nothing; Exit dark mode calls only onExitNight
// ============================================================
{
  resetEnv();
  let closedReasons = [];
  let exits = 0;
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({
    night: true,
    configured: true,
    onClose: r => closedReasons.push(r),
    onExitNight: () => exits++
  });
  assert.strictEqual(T.state().selected, -1, "night opens with nothing selected");
  Devices.key(K.OK, false);
  Devices.key(K.LEFT, false);
  Devices.key(K.RIGHT, false);
  assert.strictEqual(cmds.length, 0, "OK/left/right with nothing selected send nothing");

  // Up from no selection selects first device
  Devices.key(K.UP, false);
  assert.strictEqual(T.state().selected, 1);

  // Move down to Exit dark mode row and press OK
  for (let i = 0; i < 10; i++) Devices.key(K.DOWN, true);
  assert.strictEqual(T.state().rows[T.state().selected].type, "exit");
  Devices.key(K.OK, false);
  assert.strictEqual(Devices.isOpen(), false);
  assert.strictEqual(exits, 1, "Exit dark mode calls onExitNight");
  assert.deepStrictEqual(closedReasons, [], "Exit dark mode does NOT call onClose");
}

// ============================================================
// 7. Night mode without configured: no polling, only Exit dark mode
// ============================================================
{
  resetEnv();
  let exits = 0;
  Devices.open({ night: true, configured: false, onExitNight: () => exits++ });
  assert.strictEqual(reads.length, 0, "does not poll when not configured");
  assert.strictEqual(T.state().rows.length, 1);
  assert.strictEqual(T.state().rows[0].type, "exit");
  assert.strictEqual(T.state().selected, -1);
  Devices.key(K.DOWN, false);
  assert.strictEqual(T.state().selected, 0);
  Devices.key(K.OK, false);
  assert.strictEqual(exits, 1);
}

// ============================================================
// 8. Burst of dim presses sends one command 300 ms after last press; right on off dimmable -> 10
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });
  // Move to Lamp B (off, dimmable)
  Devices.key(K.DOWN, false); // Fan
  Devices.key(K.DOWN, false); // Lamp B (skips Bedroom heading)
  assert.strictEqual(T.state().rows[T.state().selected].id, "light.lamp_b");

  // Press Right 3 times, 100 ms apart: off -> 10 -> 20 -> 30
  Devices.key(K.RIGHT, false);
  assert.strictEqual(T.state().devices[2].state, "on");
  assert.strictEqual(T.state().devices[2].brightness, 10);
  advance(100);
  Devices.key(K.RIGHT, true);
  assert.strictEqual(T.state().devices[2].brightness, 20);
  advance(100);
  Devices.key(K.RIGHT, true);
  assert.strictEqual(T.state().devices[2].brightness, 30);
  assert.strictEqual(cmds.length, 0, "nothing sent before 300 ms debounce");

  advance(299);
  assert.strictEqual(cmds.length, 0, "still not sent at 299 ms");

  cmdQueue.push({ data: { ok: true }, status: 200 });
  advance(1);
  assert.strictEqual(cmds.length, 1, "one command sent 300 ms after last press");
  assert.deepStrictEqual(cmds[0].body, { id: "light.lamp_b", do: "brightness", percent: 30 });
}

// A dim command's late answer must not settle or cancel a newer value still waiting to be sent.
for (const answer of [{ data: { error: "No" }, status: 502 }, { data: { ok: true }, status: 200 }]) {
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });
  Devices.key(K.LEFT, false);                   // Lamp A 60 -> 50
  advance(300);
  assert.strictEqual(cmds.length, 1);
  Devices.key(K.LEFT, false);                   // 40, waiting
  cmds[0].cb(answer.data, answer.status);       // the answer for 50
  assert.strictEqual(T.state().devices[0].brightness, 40);
  advance(300);
  assert.strictEqual(cmds.length, 2, "the newer value is still sent");
  assert.strictEqual(cmds[1].body.percent, 40);
  cmds[1].cb({ error: "No" }, 502);
  assert.strictEqual(T.state().devices[0].brightness, 60, "back to the last confirmed value");
}

// An unchanged read keeps the row elements (a click that straddles it is not lost); a changed one rebuilds.
{
  resetEnv();
  const read = b => { const d = sampleDevices(); d[0].brightness = b; return { data: { connected: true, at: now, devices: d }, status: 200 }; };
  readQueue.push(read(60), read(60), read(70));
  Devices.open({ night: false, configured: true });
  const first = () => createdRoot.children[2].children[0].children[1];
  const row = first();
  advance(3000);
  assert.strictEqual(reads.length, 2);
  assert.strictEqual(first(), row);
  advance(3000);
  assert.notStrictEqual(first(), row);
}

// Dark: Down pressed while the list is loading lands on Exit; when the devices arrive nothing is
// selected, so an OK meant for the first lamp cannot light up the room. While loading, Exit works.
for (const slow of [true, false]) {
  resetEnv();
  let exits = 0;
  readQueue.push("defer");
  Devices.open({ night: true, configured: true, onExitNight: () => exits++ });
  Devices.key(K.DOWN, false);
  if (slow) reads[0].cb({ connected: true, at: now, devices: sampleDevices() }, 200);
  Devices.key(K.OK, false);
  assert.strictEqual(exits, slow ? 0 : 1);
  assert.strictEqual(cmds.length, 0);
  if (slow) { Devices.key(K.DOWN, false); assert.strictEqual(T.state().rows[T.state().selected].id, "light.lamp_a"); }
}

// Room names are data, never object properties.
assert.strictEqual(T.buildRows([{ id: "light.x", name: "X", room: "constructor", state: "on" }], false).length, 2);

// ============================================================
// 9. Optimistic state, "..." after 400 ms, rollback and row message on failure
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });

  cmdQueue.push("defer");
  Devices.key(K.OK, false); // Lamp A on(60) -> off
  assert.strictEqual(T.state().devices[0].state, "off", "optimistic state shown at once");
  assert.strictEqual(T.state().pending["light.lamp_a"].slow, false, "not slow before 400 ms");

  advance(400);
  assert.strictEqual(T.state().pending["light.lamp_a"].slow, true, "slow (...) shown at 400 ms");
  assert.ok(T.stateLabel(T.state().devices[0], true).indexOf("\u2026") >= 0);

  // Command fails -> rollback to on(60) and show row error
  cmds[0].cb({ error: "Home Assistant refused" }, 502);
  assert.strictEqual(T.state().devices[0].state, "on", "rolled back to confirmed state");
  assert.strictEqual(T.state().devices[0].brightness, 60, "rolled back to confirmed brightness");
  assert.strictEqual(T.state().rowErrors["light.lamp_a"], "Home Assistant refused");
}

// ============================================================
// 10. Stale read does not overwrite pending device (in-flight or < 1.5 s after answer)
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });

  // Send OK on Lamp A (on -> off), defer command answer
  cmdQueue.push("defer");
  Devices.key(K.OK, false);
  assert.strictEqual(T.state().devices[0].state, "off");

  // Poll arrives while command is still in-flight reporting old state "on"
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  advance(3000);
  assert.strictEqual(T.state().devices[0].state, "off", "in-flight device not overwritten by read");

  // Command succeeds at current `now`
  cmds[0].cb({ ok: true }, 200);
  // 1 s follow-up read arrives reporting stale "on" (still < 1.5 s after answer)
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  advance(1000);
  assert.strictEqual(T.state().devices[0].state, "off", "recently answered (< 1.5 s) device not overwritten");

  // 2 s later (3 s after command, >= 1.5 s after answer): read IS accepted
  const updated = sampleDevices();
  updated[0].state = "on";
  updated[0].brightness = 42;
  readQueue.push({ data: { connected: true, at: now, devices: updated }, status: 200 });
  advance(2000);
  assert.strictEqual(T.state().devices[0].state, "on", "read accepted after 1.5 s hold");
  assert.strictEqual(T.state().devices[0].brightness, 42);
}

// ============================================================
// 11. Unavailable and missing rows send nothing
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });

  // Move to Dead lamp (unavailable)
  Devices.key(K.DOWN, false); // Fan
  Devices.key(K.DOWN, false); // Lamp B
  Devices.key(K.DOWN, false); // Dead lamp
  assert.strictEqual(T.state().rows[T.state().selected].id, "light.dead");
  Devices.key(K.OK, false);
  Devices.key(K.LEFT, false);
  Devices.key(K.RIGHT, false);
  assert.strictEqual(cmds.length, 0, "unavailable device sends nothing");

  // Move to Gone plug (missing)
  Devices.key(K.DOWN, false);
  assert.strictEqual(T.state().rows[T.state().selected].id, "switch.gone");
  Devices.key(K.OK, false);
  Devices.key(K.LEFT, false);
  Devices.key(K.RIGHT, false);
  assert.strictEqual(cmds.length, 0, "missing device sends nothing");
}

// ============================================================
// 12. Auto-close at 60 s (day) and 20 s (night), reset by a key
// ============================================================
{
  resetEnv();
  let reasons = [];
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true, onClose: r => reasons.push(r) });

  advance(50000);
  assert.strictEqual(Devices.isOpen(), true);
  Devices.key(K.DOWN, false); // resets 60 s timer
  advance(50000);
  assert.strictEqual(Devices.isOpen(), true, "key reset the 60 s auto-close timer");
  advance(10000);
  assert.strictEqual(Devices.isOpen(), false, "auto-closed at 60 s after last key");
  assert.deepStrictEqual(reasons, ["timeout"]);

  // Night mode: 20 s
  resetEnv();
  reasons = [];
  Devices.open({ night: true, configured: false, onClose: r => reasons.push(r) });
  advance(15000);
  assert.strictEqual(Devices.isOpen(), true);
  Devices.key(K.DOWN, false); // resets 20 s timer
  advance(19999);
  assert.strictEqual(Devices.isOpen(), true);
  advance(1);
  assert.strictEqual(Devices.isOpen(), false, "night auto-closed at 20 s");
  assert.deepStrictEqual(reasons, ["timeout"]);
}

// ============================================================
// 13. onClose called exactly once with the right reason
// ============================================================
{
  resetEnv();
  let reasons = [];
  Devices.open({ night: false, configured: false, onClose: r => reasons.push(r) });
  Devices.key(K.BACK, false);
  Devices.close("app");
  Devices.key(K.ESC, false);
  assert.deepStrictEqual(reasons, ["back"], "onClose called once with 'back'");

  resetEnv();
  reasons = [];
  Devices.open({ night: false, configured: false, onClose: r => reasons.push(r) });
  Devices.close("app");
  Devices.close("timeout");
  assert.deepStrictEqual(reasons, ["app"], "onClose called once with 'app'");
}

// ============================================================
// 14. Closing stops all polling and timers, flushes pending dim, ignores late answers
// ============================================================
{
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });

  // Start a dim burst (Lamp A: 60 -> 70 -> 80) and close before 300 ms debounce fires
  Devices.key(K.RIGHT, false);
  Devices.key(K.RIGHT, false);
  assert.strictEqual(cmds.length, 0);

  // Also queue a deferred read before closing
  readQueue.push("defer");
  advance(3000); // triggers read #2 (deferred), wait - 3000 > 300 so let's re-start a fresh dim burst!
  // Let's test flush-on-close cleanly in its own open/close cycle:
  resetEnv();
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  Devices.open({ night: false, configured: true });

  Devices.key(K.RIGHT, false); // 60 -> 70
  Devices.key(K.RIGHT, false); // 70 -> 80
  assert.strictEqual(cmds.length, 0);

  cmdQueue.push("defer");
  Devices.close("back");
  assert.strictEqual(cmds.length, 1, "pending dim value flushed on close");
  assert.deepStrictEqual(cmds[0].body, { id: "light.lamp_a", do: "brightness", percent: 80 });
  assert.strictEqual(timers.size, 0, "all timers cleared on close");

  // Advance time: no further polls should fire
  const readsBefore = reads.length;
  advance(120000);
  assert.strictEqual(reads.length, readsBefore, "no polling after close");

  // Late command answer after close changes nothing and throws nothing
  assert.doesNotThrow(() => cmds[0].cb({ ok: true }, 200));
  assert.doesNotThrow(() => cmds[0].cb({ error: "fail" }, 502));
  assert.strictEqual(Devices.isOpen(), false);
}

// Late read answer after close changes nothing and throws nothing
{
  resetEnv();
  readQueue.push("defer");
  Devices.open({ night: false, configured: true });
  Devices.close("app");
  assert.strictEqual(timers.size, 0);
  assert.doesNotThrow(() => reads[0].cb({ connected: true, at: now, devices: sampleDevices() }, 200));
  assert.strictEqual(timers.size, 0, "late read does not restart polling");
}

// ============================================================
// 15. Error & empty states (loading, empty, 409/not connected, helper down, HA down keeps greyed list)
// ============================================================
{
  resetEnv();
  readQueue.push("defer");
  Devices.open({ night: false, configured: true });
  assert.strictEqual(T.state().loadState, "loading");

  // Empty device list
  reads[0].cb({ connected: true, at: now, devices: [] }, 200);
  assert.strictEqual(T.state().loadState, "empty");

  // 409 -> sign in again
  readQueue.push({ data: { error: "Sign in" }, status: 409 });
  advance(3000);
  assert.strictEqual(T.state().loadState, "not_connected");
  assert.strictEqual(T.state().bannerError, "Sign in to Home Assistant again on the setup page");

  // Populate devices, then HA fails (502) -> last list kept and marked stale
  readQueue.push({ data: { connected: true, at: now, devices: sampleDevices() }, status: 200 });
  advance(3000);
  assert.strictEqual(T.state().devices.length, 5);
  assert.strictEqual(T.state().stale, false);

  readQueue.push({ data: { error: "Home Assistant did not answer." }, status: 502 });
  advance(3000);
  assert.strictEqual(T.state().loadState, "error");
  assert.strictEqual(T.state().stale, true, "last list stays greyed on read failure");
  assert.strictEqual(T.state().devices.length, 5);

  // Helper not answering (status 0)
  readQueue.push({ data: null, status: 0 });
  advance(3000);
  assert.strictEqual(T.state().loadState, "error");
  assert.ok(/helper/i.test(T.state().bannerError));
  assert.strictEqual(T.state().stale, true);
}

// Restore globals
global.setTimeout = realSetTimeout;
global.clearTimeout = realClearTimeout;
Date.now = realDateNow;

console.log("devices checks passed");
