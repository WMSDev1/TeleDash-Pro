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
