"use strict";
// Runs the real kiosk script against a fake luna-send that plays a power sequence, and checks when
// it puts the dashboard in front. Each case takes a few seconds: the kiosk's boot settle counts real
// seconds (the dashboard must hold the front for 5 in a row).
var fs = require("fs");
var os = require("os");
var path = require("path");
var cp = require("child_process");
var assert = require("assert");

var KIOSK = path.join(__dirname, "..", "kiosk", "teledash-kiosk.sh");

// The fake answers the four calls the kiosk makes. A launch leaves a mark; from then on the
// dashboard is the app in front.
var FAKE = [
  "#!/bin/sh",
  "D=\"$FAKE_DIR\"",
  "case \"$*\" in",
  "  *getPowerState*) cat \"$D/power\"; sleep 60 ;;",
  "  *getForegroundAppInfo*subscribe*) echo '{\"appId\": \"com.webos.app.hdmi2\"}'; sleep 60 ;;",
  "  *getForegroundAppInfo*) if [ -e \"$D/launched\" ]; then echo '{\"appId\": \"com.teledashpro.dashboard\"}'; else echo '{\"appId\": \"com.webos.app.hdmi2\"}'; fi ;;",
  "  *applicationmanager/launch*) echo launch >> \"$D/launched\" ;;",
  "esac",
  ""
].join("\n");

function run(states, enabled, waitMs) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "teledash-kiosk-"));
  var bin = path.join(dir, "bin"), data = path.join(dir, "data");
  fs.mkdirSync(bin); fs.mkdirSync(data);
  fs.writeFileSync(path.join(bin, "luna-send"), FAKE, { mode: 493 });
  fs.writeFileSync(path.join(dir, "power"), states.map(function (s) { return "{ \"returnValue\": true, \"state\": \"" + s + "\" }"; }).join("\n") + "\n");
  fs.writeFileSync(path.join(data, "kiosk.conf"), "ENABLED=" + enabled + "\nDELAY=1\n");
  var log = "";
  var p = cp.spawn("sh", [KIOSK], {
    detached: true,                                  // its own process group, so the whole tree can be stopped
    env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, FAKE_DIR: dir, TELEDASH_DATA: data, TELEDASH_TMP: dir })
  });
  p.stdout.on("data", function (c) { log += c; });
  p.stderr.on("data", function (c) { log += c; });
  return new Promise(function (resolve) {
    setTimeout(function () {
      try { process.kill(-p.pid, "SIGKILL"); } catch (e) { /* already gone */ }
      var launched = fs.existsSync(path.join(dir, "launched"));
      var usage = fs.existsSync(path.join(data, "usage.log")) ? fs.readFileSync(path.join(data, "usage.log"), "utf8") : "";
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
      resolve({ launched: launched, log: log, usage: usage });
    }, waitMs);
  });
}

// The watchdog: the kiosk script is copied beside a fake start.sh that records how it was called,
// and a fake curl answers (exit 0) or not (exit 7, connection refused). Checks run every second.
function runWatchdog(curlExit, waitMs) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "teledash-watch-"));
  var bin = path.join(dir, "bin"), data = path.join(dir, "data"), sys = path.join(dir, "system");
  fs.mkdirSync(bin); fs.mkdirSync(data); fs.mkdirSync(sys);
  fs.writeFileSync(path.join(bin, "luna-send"), FAKE, { mode: 493 });
  fs.writeFileSync(path.join(bin, "curl"), "#!/bin/sh\nexit " + curlExit + "\n", { mode: 493 });
  fs.copyFileSync(KIOSK, path.join(sys, "teledash-kiosk.sh"));
  fs.writeFileSync(path.join(sys, "start.sh"), "echo \"$1\" >> \"$FAKE_DIR/restarts\"\n");
  fs.writeFileSync(path.join(dir, "power"), "{ \"returnValue\": true, \"state\": \"Active\" }\n");
  fs.writeFileSync(path.join(data, "kiosk.conf"), "ENABLED=0\n");
  var log = "";
  var p = cp.spawn("sh", [path.join(sys, "teledash-kiosk.sh")], {
    detached: true,
    env: Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, FAKE_DIR: dir, TELEDASH_DATA: data, TELEDASH_TMP: dir, TELEDASH_WATCHDOG_SECS: "1" })
  });
  p.stdout.on("data", function (c) { log += c; });
  p.stderr.on("data", function (c) { log += c; });
  return new Promise(function (resolve) {
    setTimeout(function () {
      try { process.kill(-p.pid, "SIGKILL"); } catch (e) { /* already gone */ }
      var f = path.join(dir, "restarts");
      var restarts = fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n") : [];
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
      resolve({ restarts: restarts, log: log });
    }, waitMs);
  });
}

// start.sh server: the real start.sh in a temporary package whose server and kiosk are stand-ins that
// just wait. Restarting the server alone must give it a new pid and leave the kiosk running.
var START = path.join(__dirname, "..", "kiosk", "start.sh");
function runServerOnly() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "teledash-start-"));
  var bin = path.join(dir, "bin"), data = path.join(dir, "data");
  ["bin", "data", "system", "server"].forEach(function (d) { fs.mkdirSync(path.join(dir, d)); });
  fs.writeFileSync(path.join(bin, "luna-send"), "#!/bin/sh\n", { mode: 493 });
  fs.copyFileSync(START, path.join(dir, "system", "start.sh"));
  fs.writeFileSync(path.join(dir, "system", "teledash-kiosk.sh"), "sleep 30\n");
  fs.writeFileSync(path.join(dir, "server", "server.js"), "setTimeout(function () {}, 30000);\n");
  fs.writeFileSync(path.join(dir, "appinfo.json"), "{ \"version\": \"9.9.9\" }\n");
  var env = Object.assign({}, process.env, { PATH: bin + ":" + process.env.PATH, TELEDASH_DATA: data, TELEDASH_TMP: dir });
  function start(mode) { return cp.execFileSync("sh", [path.join(dir, "system", "start.sh"), mode], { env: env, encoding: "utf8" }); }
  function pid(name) { return +fs.readFileSync(path.join(data, name + ".pid"), "utf8"); }
  function alive(p) { try { process.kill(p, 0); return true; } catch (e) { return false; } }
  return Promise.resolve().then(function () {
    start("restart");
    var kiosk = pid("kiosk"), server = pid("server");
    var out = start("server");
    var r = { out: out, kioskBefore: kiosk, kioskAfter: pid("kiosk"), kioskAlive: alive(kiosk), oldServerAlive: alive(server), serverBefore: server, serverAfter: pid("server") };
    r.newServerAlive = alive(r.serverAfter);
    try { start("stop"); } catch (e) { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
    return r;
  });
}

var cases = [
  ["waking from standby puts the dashboard in front", function () {
    return run(["Active", "Active Standby", "Active"], 1, 8000).then(function (r) {
      assert.ok(r.launched, "no launch\n" + r.log);
      assert.ok(/power: Active Standby -> Active/.test(r.log), r.log);
      assert.ok(/boot: dashboard is in front/.test(r.log), r.log);
      assert.ok(/ boot\n/.test(r.usage), "the off time is marked in the usage log");
    });
  }],
  ["a kiosk that starts with the TV already on does not launch", function () {
    return run(["Active"], 1, 3000).then(function (r) {
      assert.ok(!r.launched, r.log);
      assert.ok(/power: start -> Active/.test(r.log), r.log);
    });
  }],
  ["the picture switching back on is not a wake", function () {
    return run(["Active", "Screen Off", "Active"], 1, 3000).then(function (r) {
      assert.ok(!r.launched, r.log);
    });
  }],
  ["a helper that stops answering is restarted alone, after three misses", function () {
    return runWatchdog(7, 4600).then(function (r) {
      assert.deepStrictEqual(r.restarts, ["server"], r.log);
      assert.ok(/helper: no answer \(1 of 3\)/.test(r.log) && /helper: no answer \(3 of 3\)/.test(r.log), r.log);
      assert.ok(/helper: restarting it/.test(r.log), r.log);
    });
  }],
  ["start.sh server restarts the helper and leaves the kiosk running", function () {
    return runServerOnly().then(function (r) {
      assert.ok(/stopped server/.test(r.out) && /started server/.test(r.out), r.out);
      assert.ok(!/kiosk/.test(r.out), r.out);
      assert.strictEqual(r.kioskAfter, r.kioskBefore);
      assert.ok(r.kioskAlive, "the kiosk was stopped");
      assert.notStrictEqual(r.serverAfter, r.serverBefore);
      assert.ok(!r.oldServerAlive && r.newServerAlive, JSON.stringify(r));
    });
  }],
  ["a helper that answers is left alone", function () {
    return runWatchdog(0, 4600).then(function (r) {
      assert.deepStrictEqual(r.restarts, [], r.log);
      assert.ok(!/helper:/.test(r.log), r.log);
    });
  }],
  ["with ENABLED=0 a wake is logged but nothing is launched", function () {
    return run(["Active", "Active Standby", "Active"], 0, 3000).then(function (r) {
      assert.ok(!r.launched, r.log);
      assert.ok(/woke up; not launching \(ENABLED=0\)/.test(r.log), r.log);
    });
  }]
];

var failed = 0;
(function next(i) {
  if (i >= cases.length) { console.log(failed ? failed + " failed" : "all " + cases.length + " passed"); process.exit(failed ? 1 : 0); }
  Promise.resolve().then(cases[i][1]).then(function () { console.log("ok   " + cases[i][0]); }, function (e) {
    failed++; console.log("FAIL " + cases[i][0] + "\n     " + e.message.split("\n").join("\n     "));
  }).then(function () { next(i + 1); });
})(0);
