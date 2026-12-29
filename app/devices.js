// The Devices panel: Home Assistant lights and switches, and the menu shown in dark mode
// (CONTRACT.md "Devices panel"). Owns its DOM under #devices (created on first open), its
// timers and polling; never changes body classes.
//   Devices.open({ night, configured, onClose, onExitNight })
//   Devices.close(reason)
//   Devices.isOpen()
//   Devices.key(keyCode, repeat)
//   Devices.demo              true when ?devices=demo is in the URL (invented devices, no helper)
var Devices = (function () {
  var POLL_MS = 3000;
  var AFTER_CMD_MS = 1000;
  var FOLLOWUP_MS = 2000;
  var DAY_IDLE_MS = 60000;
  var NIGHT_IDLE_MS = 20000;
  var SLOW_MS = 400;
  var DIM_DEBOUNCE_MS = 300;
  var HOLD_MS = 1500;
  var ROW_ERR_MS = 5000;
  var K = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13, BACK: 461, ESC: 27, BKSP: 8 };
  var demo = typeof location !== "undefined" && /[?&]devices=demo/.test(location.search);

  // ---- pure functions (exposed via Devices._test) ----

  function trim(s) {
    return String(s == null ? "" : s).replace(/^\s+|\s+$/g, "");
  }

  function cloneDevice(d) {
    return {
      id: d.id,
      name: d.name,
      room: d.room || "",
      kind: d.kind,
      state: d.state,
      dimmable: !!d.dimmable,
      brightness: typeof d.brightness === "number" ? d.brightness : null
    };
  }

  // Group devices by room in the order each room first appears; devices with an empty room come
  // under "Other" (at the end, unless "Other" appeared earlier), or with no heading at all if no
  // device has a room. In night mode, append the "Exit dark mode" row at the end.
  function buildRows(list, night) {
    var items = list || [];
    var hasRoom = false;
    var i, r;
    for (i = 0; i < items.length; i++) {
      if (trim(items[i].room) !== "") { hasRoom = true; break; }
    }
    var rows = [];
    if (!hasRoom) {
      for (i = 0; i < items.length; i++) {
        rows.push({ type: "device", id: items[i].id, device: items[i] });
      }
    } else {
      var order = [];
      var groups = {};
      var ungrouped = [];
      for (i = 0; i < items.length; i++) {
        r = trim(items[i].room);
        if (!r) {
          ungrouped.push(items[i]);
        } else {
          if (!groups["$" + r]) { groups["$" + r] = []; order.push(r); }
          groups["$" + r].push(items[i]);
        }
      }
      if (ungrouped.length) {
        if (!groups["$Other"]) { groups["$Other"] = []; order.push("Other"); }
        for (i = 0; i < ungrouped.length; i++) groups["$Other"].push(ungrouped[i]);
      }
      for (i = 0; i < order.length; i++) {
        var roomName = order[i];
        rows.push({ type: "heading", title: roomName });
        var g = groups["$" + roomName];
        for (var j = 0; j < g.length; j++) {
          rows.push({ type: "device", id: g[j].id, device: g[j] });
        }
      }
    }
    if (night) rows.push({ type: "exit", id: "__exit__", title: "Exit dark mode" });
    return rows;
  }

  function isSelectable(row) {
    return !!row && row.type !== "heading";
  }

  // Move selection by dir (-1 up, 1 down), skipping headings and stopping at both ends.
  // From no selection (current < 0), either direction selects the first selectable row.
  function moveSelection(rows, current, dir) {
    if (!rows || !rows.length) return -1;
    var first = -1, i;
    for (i = 0; i < rows.length; i++) {
      if (isSelectable(rows[i])) { first = i; break; }
    }
    if (first < 0) return -1;
    if (current == null || current < 0) return first;
    for (i = current + dir; i >= 0 && i < rows.length; i += dir) {
      if (isSelectable(rows[i])) return i;
    }
    return isSelectable(rows[current]) ? current : first;
  }

  // Next brightness value for left (-1) or right (+1) on a device.
  // Steps by 10 between 10 and 100. Right on an off dimmable light returns 10.
  // Returns null when dimming does not apply (switch, non-dimmable, unavailable, missing, or left on off).
  function nextBrightness(device, dir) {
    if (!device || device.kind !== "light" || !device.dimmable) return null;
    if (device.state === "unavailable" || device.state === "missing") return null;
    if (device.state === "off") return dir > 0 ? 10 : null;
    if (device.state !== "on") return null;
    var cur = typeof device.brightness === "number" ? device.brightness : 100;
    var next = cur + (dir > 0 ? 10 : -10);
    if (next < 10) next = 10;
    if (next > 100) next = 100;
    return next;
  }

  // Translate a remote key on the currently selected row (or null if nothing selected) into an action.
  // Repeats count for arrow keys only.
  function keyCommand(row, keyCode, repeat) {
    var isArrow = keyCode === K.UP || keyCode === K.DOWN || keyCode === K.LEFT || keyCode === K.RIGHT;
    if (repeat && !isArrow) return null;
    if (keyCode === K.BACK || keyCode === K.ESC || keyCode === K.BKSP) {
      return { type: "close", reason: "back" };
    }
    if (keyCode === K.UP) return { type: "move", dir: -1 };
    if (keyCode === K.DOWN) return { type: "move", dir: 1 };
    if (!row) return null;
    if (keyCode === K.OK) {
      if (row.type === "exit") return { type: "exitNight" };
      if (row.type !== "device") return null;
      var d = row.device;
      if (!d || d.state === "unavailable" || d.state === "missing") return null;
      return { type: "cmd", body: { id: d.id, "do": d.state === "on" ? "off" : "on" } };
    }
    if (keyCode === K.LEFT || keyCode === K.RIGHT) {
      if (row.type !== "device") return null;
      var next = nextBrightness(row.device, keyCode === K.RIGHT ? 1 : -1);
      if (next === null) return null;
      if (row.device.state === "on" && row.device.brightness === next) return null;
      return { type: "dim", body: { id: row.device.id, "do": "brightness", percent: next } };
    }
    return null;
  }

  // Merge a fresh device list from the helper with pending/recently-answered local commands.
  // Devices whose command is unanswered or was answered under HOLD_MS (1.5 s) ago keep their
  // optimistic state and brightness.
  function mergeDevices(freshList, pendingById, now) {
    var out = [];
    var items = freshList || [];
    var pend = pendingById || {};
    for (var i = 0; i < items.length; i++) {
      var d = cloneDevice(items[i]);
      var p = pend[d.id];
      var keep = p && (p.inFlight || (p.answeredAt > 0 && (now - p.answeredAt) < HOLD_MS));
      if (keep) {
        d.state = p.state;
        d.brightness = p.brightness;
      }
      out.push(d);
    }
    return out;
  }

  function stateLabel(device, slow) {
    if (!device) return "";
    var base;
    if (device.state === "unavailable" || device.state === "missing") base = "Unavailable";
    else if (device.state === "on") {
      base = device.dimmable && typeof device.brightness === "number" ? device.brightness + "%" : "On";
    } else if (device.state === "off") base = "Off";
    else base = "Unknown";
    return slow ? base + " \u2026" : base;
  }

  // ---- demo data for ?devices=demo (invented names, no helper) ----

  var Demo = (function () {
    var list = [
      { id: "light.lamp_a", name: "Lamp A", room: "Living room", kind: "light", state: "on", dimmable: true, brightness: 60 },
      { id: "light.floor_lamp", name: "Floor lamp", room: "Living room", kind: "light", state: "off", dimmable: true, brightness: null },
      { id: "switch.fan", name: "Fan", room: "Living room", kind: "switch", state: "off", dimmable: false, brightness: null },
      { id: "light.lamp_b", name: "Lamp B", room: "Bedroom", kind: "light", state: "on", dimmable: true, brightness: 30 },
      { id: "light.reading", name: "Reading light", room: "Bedroom", kind: "light", state: "on", dimmable: false, brightness: null },
      { id: "switch.hall_plug", name: "Hall plug", room: "", kind: "switch", state: "unavailable", dimmable: false, brightness: null }
    ];
    return {
      state: function (cb) {
        var copy = [];
        for (var i = 0; i < list.length; i++) copy.push(cloneDevice(list[i]));
        cb({ connected: true, at: Date.now(), devices: copy }, 200);
      },
      cmd: function (body, cb) {
        var target = null;
        for (var i = 0; i < list.length; i++) if (list[i].id === body.id) { target = list[i]; break; }
        if (!target || target.state === "unavailable" || target.state === "missing") {
          cb({ error: "Device is unavailable." }, 409);
          return;
        }
        if (body["do"] === "on") {
          target.state = "on";
          if (target.dimmable && target.brightness == null) target.brightness = 100;
        } else if (body["do"] === "off") {
          target.state = "off";
          target.brightness = null;
        } else if (body["do"] === "brightness" && target.dimmable) {
          target.state = "on";
          target.brightness = body.percent;
        }
        cb({ ok: true }, 200);
      }
    };
  })();

  function getSrc() {
    if (demo) return Demo;
    return {
      state: function (cb) { Settings.devices(cb); },
      cmd: function (body, cb) { Settings.devicesDo(body, cb); }
    };
  }

  // ---- state ----

  var shown = false;
  var openId = 0;
  var readSeq = 0;
  var night = false;
  var configured = false;
  var hooks = {};
  var devices = [];
  var rows = [];
  var selected = -1;
  var hasChosen = false;
  var listed = false;            // a device list has arrived since opening
  var loadState = "idle";        // "idle" | "loading" | "ready" | "empty" | "not_connected" | "error"
  var bannerError = "";
  var stale = false;
  var pending = {};              // id -> { inFlight, answeredAt, state, brightness, confirmed, slow, dimValue }
  var rowErrors = {};            // id -> string
  var cmdSeqs = {};              // id -> number
  var pollTimer = null;
  var followUpMs = 0;
  var idleTimer = null;
  var dimTimers = {};            // id -> timer
  var slowTimers = {};           // id -> timer
  var errTimers = {};            // id -> timer

  // ---- DOM (created on first open; never touched at load time) ----

  var rootEl = null, headEl = null, bannerEl = null, winEl = null, listEl = null, footEl = null;
  var rowEls = [];
  var scrollY = 0;

  function mk(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function ensureDom() {
    if (rootEl || typeof document === "undefined" || !document.body) return;
    rootEl = document.getElementById("devices");
    if (!rootEl) {
      rootEl = mk("div", "", null);
      rootEl.id = "devices";
      document.body.appendChild(rootEl);
    }
    rootEl.textContent = "";
    headEl = mk("div", "dev-head", "Devices");
    bannerEl = mk("div", "dev-banner", "");
    winEl = mk("div", "dev-win", null);
    listEl = mk("div", "dev-list", null);
    winEl.appendChild(listEl);
    footEl = mk("div", "dev-foot", "");
    rootEl.appendChild(headEl);
    rootEl.appendChild(bannerEl);
    rootEl.appendChild(winEl);
    rootEl.appendChild(footEl);
  }

  function updateScroll() {
    if (!winEl || !listEl) return;
    if (selected < 0 || !rowEls[selected]) {
      scrollY = 0;
      listEl.style.transform = "translateY(0px)";
      return;
    }
    var viewH = winEl.clientHeight;
    if (!viewH) return;
    var r = rowEls[selected];
    var top = r.offsetTop || 0;
    var h = r.offsetHeight || 76;
    var margin = 76;
    if (top - scrollY < margin) scrollY = top - margin;
    else if (top + h - scrollY > viewH - margin) scrollY = top + h - (viewH - margin);
    var maxScroll = Math.max(0, (listEl.scrollHeight || 0) - viewH);
    if (scrollY < 0) scrollY = 0;
    if (scrollY > maxScroll) scrollY = maxScroll;
    listEl.style.transform = "translateY(" + (-Math.round(scrollY)) + "px)";
  }

  function markSelection() {
    if (!rootEl) return;
    drawn = "";
    for (var i = 0; i < rowEls.length; i++) {
      if (!rowEls[i] || rows[i].type === "heading") continue;
      if (i === selected) rowEls[i].classList.add("focus");
      else rowEls[i].classList.remove("focus");
    }
    updateScroll();
  }

  function statusMessage() {
    if (loadState === "loading") return "Loading\u2026";
    if (loadState === "empty") return "Choose devices on the setup page";
    if (loadState === "not_connected") return bannerError || "Sign in to Home Assistant again on the setup page";
    if (loadState === "error") return bannerError || "Home Assistant did not answer.";
    return "";
  }

  var drawn = "";                // what the rows on screen were built from
  function slowIds() {
    var out = [];
    for (var id in pending) if (pending.hasOwnProperty(id) && pending[id].slow) out.push(id);
    return out;
  }

  function render() {
    if (!rootEl) return;
    // Nothing new to show: keep the rows, so a pointer click that straddles a read is not lost.
    var view = JSON.stringify([shown, night, stale, statusMessage(), loadState, rows, selected, rowErrors, slowIds()]);
    if (view === drawn) return;
    drawn = view;
    rootEl.className = (shown ? "open" : "") + (night ? " night" : "") + (stale ? " stale" : "");
    headEl.textContent = night ? "Dark mode" : "Devices";
    var msg = statusMessage();
    bannerEl.textContent = msg;
    bannerEl.className = "dev-banner" + (msg ? " show" : "") + (loadState === "error" || loadState === "not_connected" ? " err" : "");

    listEl.textContent = "";
    rowEls = [];
    for (var i = 0; i < rows.length; i++) {
      (function (idx, row) {
        var el;
        if (row.type === "heading") {
          el = mk("div", "dev-heading", row.title);
        } else if (row.type === "exit") {
          el = mk("div", "dev-row dev-exit" + (idx === selected ? " focus" : ""), null);
          el.appendChild(mk("div", "dev-name", row.title));
          el.addEventListener("mouseenter", function () {
            if (!shown) return;
            hasChosen = true;
            if (selected !== idx) { selected = idx; markSelection(); }
          });
          el.addEventListener("click", function () {
            if (!shown) return;
            hasChosen = true;
            selected = idx;
            resetIdle();
            triggerExitNight();
          });
        } else {
          var d = row.device;
          var unavail = d.state === "unavailable" || d.state === "missing";
          var p = pending[d.id];
          var cls = "dev-row" + (idx === selected ? " focus" : "") +
            (unavail ? " unavail" : "") + (d.state === "on" ? " on" : "");
          el = mk("div", cls, null);
          var main = mk("div", "dev-main", null);
          main.appendChild(mk("div", "dev-name", d.name));
          main.appendChild(mk("div", "dev-val", stateLabel(d, !!(p && p.slow))));
          el.appendChild(main);
          if (d.dimmable) {
            var track = mk("div", "dev-bar", null);
            var fill = mk("div", "dev-fill", null);
            var pct = d.state === "on" && typeof d.brightness === "number" ? d.brightness : 0;
            fill.style.width = pct + "%";
            track.appendChild(fill);
            el.appendChild(track);
          }
          if (rowErrors[d.id]) {
            el.appendChild(mk("div", "dev-err", rowErrors[d.id]));
          }
          el.addEventListener("mouseenter", function () {
            if (!shown) return;
            hasChosen = true;
            if (selected !== idx) { selected = idx; markSelection(); }
          });
          el.addEventListener("click", function () {
            if (!shown) return;
            hasChosen = true;
            selected = idx;
            resetIdle();
            markSelection();
            var act = keyCommand(rows[selected], K.OK, false);
            if (act) runAction(act);
          });
        }
        listEl.appendChild(el);
        rowEls.push(el);
      })(i, rows[i]);
    }
    footEl.textContent = "OK on/off \u00b7 Left/Right dim \u00b7 Back close";
    updateScroll();
  }

  // ---- timers & helpers ----

  function clearMapTimers(map) {
    for (var k in map) {
      if (map.hasOwnProperty(k)) {
        clearTimeout(map[k]);
        delete map[k];
      }
    }
  }

  function resetIdle() {
    clearTimeout(idleTimer);
    if (!shown) return;
    var myOpen = openId;
    idleTimer = setTimeout(function () {
      if (shown && myOpen === openId) close("timeout");
    }, night ? NIGHT_IDLE_MS : DAY_IDLE_MS);
  }

  function findDevice(id) {
    for (var i = 0; i < devices.length; i++) if (devices[i].id === id) return devices[i];
    return null;
  }

  function selectedId() {
    return selected >= 0 && rows[selected] ? rows[selected].id : null;
  }

  function restoreSelection(keepId) {
    if (keepId != null) {
      for (var i = 0; i < rows.length; i++) {
        if (isSelectable(rows[i]) && rows[i].id === keepId) { selected = i; return; }
      }
    }
    if (!night && !hasChosen) {
      selected = moveSelection(rows, -1, 1);
      return;
    }
    if (selected >= 0) {
      if (selected >= rows.length || !isSelectable(rows[selected])) {
        selected = moveSelection(rows, Math.min(selected, rows.length - 1), -1);
      }
    }
  }

  function scheduleAfterCmd() {
    if (!shown || !configured) return;
    clearTimeout(pollTimer);
    followUpMs = FOLLOWUP_MS;
    var myOpen = openId;
    pollTimer = setTimeout(function () {
      if (shown && myOpen === openId) readNow();
    }, AFTER_CMD_MS);
  }

  function prunePending(now) {
    for (var id in pending) {
      if (!pending.hasOwnProperty(id)) continue;
      var p = pending[id];
      if (!p.inFlight && p.answeredAt > 0 && (now - p.answeredAt) >= HOLD_MS) {
        delete pending[id];
      }
    }
  }

  // ---- reading from the helper ----

  function readNow() {
    clearTimeout(pollTimer);
    if (!shown || !configured) return;
    var myOpen = openId;
    var myRead = ++readSeq;
    getSrc().state(function (d, status) {
      if (!shown || myOpen !== openId || myRead !== readSeq) return;
      var nextMs = followUpMs || POLL_MS;
      followUpMs = 0;
      pollTimer = setTimeout(function () {
        if (shown && myOpen === openId) readNow();
      }, nextMs);

      var now = Date.now();
      var keepId = selectedId();
      if (status === 409 || (d && d.connected === false)) {
        loadState = "not_connected";
        bannerError = "Sign in to Home Assistant again on the setup page";
        stale = devices.length > 0;
      } else if (status >= 200 && status < 300 && d && d.connected === true && d.devices instanceof Array) {
        stale = false;
        bannerError = "";
        devices = mergeDevices(d.devices, pending, now);
        prunePending(now);
        // Until now Exit dark mode was the only row. Someone pressing Down and OK for the first lamp
        // must not find it selected when the lamps appear.
        if (!listed && night && keepId === "__exit__") { selected = -1; keepId = null; }
        listed = true;
        loadState = devices.length ? "ready" : "empty";
        rows = buildRows(devices, night);
        restoreSelection(keepId);
      } else if (status === 0) {
        loadState = "error";
        bannerError = "Setup helper is not running.";
        stale = devices.length > 0;
      } else {
        loadState = "error";
        bannerError = (d && d.error) || "Home Assistant did not answer.";
        stale = devices.length > 0;
      }
      render();
    });
  }

  // ---- sending commands ----

  function setRowError(id, msg) {
    clearTimeout(errTimers[id]);
    rowErrors[id] = msg;
    var myOpen = openId;
    errTimers[id] = setTimeout(function () {
      delete errTimers[id];
      if (!shown || myOpen !== openId) return;
      delete rowErrors[id];
      render();
    }, ROW_ERR_MS);
  }

  function sendNow(id, body) {
    var myOpen = openId;
    var mySeq = (cmdSeqs[id] || 0) + 1;
    cmdSeqs[id] = mySeq;
    clearTimeout(slowTimers[id]);
    slowTimers[id] = setTimeout(function () {
      delete slowTimers[id];
      if (!shown || myOpen !== openId || cmdSeqs[id] !== mySeq) return;
      if (pending[id] && pending[id].inFlight) {
        pending[id].slow = true;
        render();
      }
    }, SLOW_MS);

    getSrc().cmd(body, function (ans, status) {
      if (!shown || myOpen !== openId || cmdSeqs[id] !== mySeq) return;   // a newer command has its own timer
      clearTimeout(slowTimers[id]);
      delete slowTimers[id];
      var p = pending[id];
      if (status >= 200 && status < 300 && ans && ans.ok) {
        if (p) {
          p.inFlight = false;
          p.slow = false;
          p.answeredAt = Date.now();
          p.confirmed = { state: p.state, brightness: p.brightness };
        }
      } else {
        var d = findDevice(id);
        if (d && p && p.confirmed) {
          d.state = p.confirmed.state;
          d.brightness = p.confirmed.brightness;
        }
        delete pending[id];
        setRowError(id, (ans && ans.error) || (status === 0 ? "Helper did not answer." : "Could not change device."));
      }
      scheduleAfterCmd();
      render();
    });
  }

  function beginOptimistic(d, newState, newBrightness, dimValue) {
    var prev = pending[d.id];
    var confirmed = prev && prev.confirmed ? prev.confirmed : { state: d.state, brightness: d.brightness };
    d.state = newState;
    d.brightness = newBrightness;
    pending[d.id] = {
      inFlight: true,
      answeredAt: 0,
      state: newState,
      brightness: newBrightness,
      confirmed: confirmed,
      slow: false,
      dimValue: dimValue
    };
    // An answer still on its way belongs to an older command: it must not settle this one.
    cmdSeqs[d.id] = (cmdSeqs[d.id] || 0) + 1;
    clearTimeout(errTimers[d.id]);
    delete errTimers[d.id];
    delete rowErrors[d.id];
  }

  function flushDims() {
    var ids = [];
    for (var id in dimTimers) {
      if (dimTimers.hasOwnProperty(id)) ids.push(id);
    }
    for (var i = 0; i < ids.length; i++) {
      var devId = ids[i];
      clearTimeout(dimTimers[devId]);
      delete dimTimers[devId];
      var p = pending[devId];
      if (p && typeof p.dimValue === "number") {
        var val = p.dimValue;
        p.dimValue = null;
        getSrc().cmd({ id: devId, "do": "brightness", percent: val }, function () {});
      }
    }
  }

  function triggerExitNight() {
    var exitCb = hooks.onExitNight;
    close("exitNight");
    if (exitCb) exitCb();
  }

  function runAction(act) {
    if (act.type === "close") { close(act.reason); return; }
    if (act.type === "exitNight") { triggerExitNight(); return; }
    if (act.type === "move") {
      hasChosen = true;
      var next = moveSelection(rows, selected, act.dir);
      if (next !== selected) {
        selected = next;
        markSelection();
      }
      return;
    }
    if (act.type === "cmd") {
      var d = findDevice(act.body.id);
      if (!d) return;
      if (dimTimers[d.id]) {
        clearTimeout(dimTimers[d.id]);
        delete dimTimers[d.id];
      }
      var targetState = act.body["do"] === "on" ? "on" : "off";
      var targetBright = targetState === "on" ? d.brightness : null;
      beginOptimistic(d, targetState, targetBright, null);
      render();
      sendNow(d.id, act.body);
      return;
    }
    if (act.type === "dim") {
      var dl = findDevice(act.body.id);
      if (!dl) return;
      var pct = act.body.percent;
      beginOptimistic(dl, "on", pct, pct);
      render();
      clearTimeout(dimTimers[dl.id]);
      var myOpen = openId;
      var devId = dl.id;
      dimTimers[devId] = setTimeout(function () {
        delete dimTimers[devId];
        if (!shown || myOpen !== openId) return;
        var p = pending[devId];
        if (!p || typeof p.dimValue !== "number") return;
        var val = p.dimValue;
        p.dimValue = null;
        sendNow(devId, { id: devId, "do": "brightness", percent: val });
      }, DIM_DEBOUNCE_MS);
    }
  }

  // ---- public API ----

  function open(opts) {
    if (shown) return;
    opts = opts || {};
    shown = true;
    openId++;
    readSeq++;
    night = !!opts.night;
    configured = !!opts.configured;
    hooks = {
      onClose: typeof opts.onClose === "function" ? opts.onClose : null,
      onExitNight: typeof opts.onExitNight === "function" ? opts.onExitNight : null
    };
    devices = [];
    rows = buildRows(devices, night);
    selected = -1;
    hasChosen = false;
    listed = false;
    loadState = configured ? "loading" : (night ? "idle" : "not_connected");
    bannerError = configured || night ? "" : "Sign in to Home Assistant again on the setup page";
    stale = false;
    pending = {};
    rowErrors = {};
    cmdSeqs = {};
    followUpMs = 0;
    scrollY = 0;

    ensureDom();
    resetIdle();
    render();
    if (configured) readNow();
  }

  function close(reason) {
    if (!shown) return;
    shown = false;
    openId++;
    readSeq++;
    flushDims();
    clearTimeout(pollTimer); pollTimer = null;
    clearTimeout(idleTimer); idleTimer = null;
    clearMapTimers(dimTimers);
    clearMapTimers(slowTimers);
    clearMapTimers(errTimers);
    followUpMs = 0;
    var onClose = hooks.onClose;
    hooks = {};
    drawn = "";
    if (rootEl) rootEl.className = "";
    if (reason !== "exitNight" && onClose) onClose(reason || "app");
  }

  function key(keyCode, repeat) {
    if (!shown) return;
    var isArrow = keyCode === K.UP || keyCode === K.DOWN || keyCode === K.LEFT || keyCode === K.RIGHT;
    if (repeat && !isArrow) return;
    resetIdle();
    var row = selected >= 0 ? rows[selected] : null;
    var act = keyCommand(row, keyCode, !!repeat);
    if (act) runAction(act);
  }

  return {
    open: open,
    close: close,
    isOpen: function () { return shown; },
    key: key,
    demo: demo,
    _test: {
      K: K,
      buildRows: buildRows,
      moveSelection: moveSelection,
      nextBrightness: nextBrightness,
      keyCommand: keyCommand,
      mergeDevices: mergeDevices,
      stateLabel: stateLabel,
      state: function () {
        return {
          open: shown,
          night: night,
          configured: configured,
          devices: devices,
          rows: rows,
          selected: selected,
          loadState: loadState,
          bannerError: bannerError,
          stale: stale,
          pending: pending,
          rowErrors: rowErrors
        };
      }
    }
  };
})();
if (typeof module !== "undefined") module.exports = Devices;
