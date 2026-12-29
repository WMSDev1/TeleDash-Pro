"use strict";
// Home Assistant: sign-in, the administrator check, renewals, the stop rule, reading and commands,
// against a fake Home Assistant (HTTP plus WebSocket) on this machine. The helper believes it is
// talking to 192.168.1.50:8123; the two ways out (lib/http and net.connect) are pointed at the fake.
var t = require("./harness");
var assert = require("assert");
var crypto = require("crypto");
var fs = require("fs");
var http = require("http");
var net = require("net");
var path = require("path");
var URL = require("url").URL;
var client = require("../lib/http");
var util = require("../lib/util");
var tv = require("../lib/tv");
var secrets = require("../lib/secrets");
var settings = require("../lib/settings");
var session = require("../lib/session");
var inspector = require("../lib/inspector");
var ha = require("../lib/homeassistant");
var config = require("../lib/config");

var HA_IP = "192.168.1.50", TV_IP = "192.168.1.60";
var ADDRESS = "http://" + HA_IP + ":8123";
var ORIGIN = "http://" + TV_IP + ":8770";
tv.lanAddress = function () { return TV_IP; };

// ---------- the fake ----------

var fake, fakePort, sent = [];

function light(id, state, brightness, modes, name) {
  return { entity_id: id, state: state, attributes: { friendly_name: name || id, brightness: brightness, supported_color_modes: modes || ["brightness"] } };
}
function plug(id, state, name) { return { entity_id: id, state: state, attributes: { friendly_name: name || id } }; }

function resetFake() {
  fake = {
    calls: [], bodies: [], headers: [],          // every request received, in order
    good: { "access-1": true },                  // access tokens that work
    refresh: { "refresh-1": true },              // refresh tokens that work
    next: 2, revoked: [], admin: false,
    states: {}, delay: 0, inFlight: 0, most: 0,
    override: null,                              // function (key, req, res) -> true when it answered itself
    ws: null                                     // function (socket, say, text) replacing the ordinary conversation
  };
  [light("light.sofa", "on", 128, ["color_temp"], "Sofa lamp"), light("light.hall", "off", null, ["onoff"], "Hall"), plug("switch.fan", "on", "Fan"),
    plug("sensor.power", "12"), plug("lock.door", "locked", "Door")].forEach(function (s) { fake.states[s.entity_id] = s; });
}
function calls(prefix) { return fake.calls.filter(function (c) { return c.indexOf(prefix) === 0; }); }

var server = http.createServer(function (req, res) {
  var chunks = [];
  req.on("data", function (c) { chunks.push(c); });
  req.on("end", function () {
    var key = req.method + " " + req.url, body = Buffer.concat(chunks).toString("utf8");
    fake.calls.push(key); fake.bodies.push(body); fake.headers.push(req.headers);
    fake.inFlight++; fake.most = Math.max(fake.most, fake.inFlight);
    function answer(status, obj) { fake.inFlight--; res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); }
    setTimeout(function () {
      if (fake.override && fake.override(key, req, res)) { fake.inFlight--; return; }
      var f = {};
      new URL("http://x/?" + body).searchParams.forEach(function (v, k) { f[k] = v; });
      if (key === "POST /auth/token") {
        var n = fake.next++;
        if (f.grant_type === "authorization_code") {
          if (f.code !== "good-code") return answer(400, { error: "invalid_request" });
          fake.refresh["refresh-" + n] = true; fake.good["access-" + n] = true;
          return answer(200, { access_token: "access-" + n, token_type: "Bearer", refresh_token: "refresh-" + n, expires_in: 1800 });
        }
        if (!fake.refresh[f.refresh_token]) return answer(400, { error: "invalid_grant" });
        fake.good["access-" + n] = true;
        return answer(200, { access_token: "access-" + n, token_type: "Bearer", expires_in: 1800 });
      }
      if (key === "POST /auth/revoke") { fake.revoked.push(f.token); delete fake.refresh[f.token]; return answer(200, null); }
      if (!fake.good[String(req.headers.authorization || "").replace(/^Bearer /, "")]) return answer(401, { message: "Unauthorized" });
      if (key === "GET /api/states") return answer(200, Object.keys(fake.states).map(function (k) { return fake.states[k]; }));
      var one = /^GET \/api\/states\/(.+)$/.exec(key);
      if (one) return fake.states[one[1]] ? answer(200, fake.states[one[1]]) : answer(404, { message: "Entity not found." });
      if (/^POST \/api\/services\//.test(key)) return answer(200, []);
      answer(404, { message: "Not found" });
    }, fake.delay);
  });
});
var sockets = [];
server.on("connection", function (s) { sockets.push(s); s.on("error", function () {}); });
server.on("upgrade", function (req, socket) {
  fake.calls.push("WS " + req.url);
  var accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  var head = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
  function frame(text) {                          // servers do not mask
    var p = Buffer.from(text), h = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
    return Buffer.concat([h, p]);
  }
  function say(obj) { socket.write(frame(JSON.stringify(obj))); }
  if (fake.ws) return fake.ws(socket, say, head, frame);
  // The handshake and the first message in one piece, as can happen on a fast network.
  socket.write(Buffer.concat([Buffer.from(head), frame(JSON.stringify({ type: "auth_required", ha_version: "2026.12.0" }))]));
  var buf = Buffer.alloc(0);
  socket.on("data", function (c) {
    var out = inspector._decodeFrames(Buffer.concat([buf, c]));
    buf = out.rest;
    out.frames.forEach(function (f) {
      if (f.opcode !== 1) return;
      var m = JSON.parse(f.payload.toString("utf8"));
      if (m.type === "auth") return say(fake.good[m.access_token] ? { type: "auth_ok" } : { type: "auth_invalid", message: "Invalid access token" });
      assert.strictEqual(m.type, "auth/current_user");
      say({ id: m.id, type: "result", success: true, result: { id: "u1", name: "TV", is_owner: false, is_admin: fake.admin, credentials: [], mfa_modules: [] } });
    });
  });
});

var realRequest = client.request, realConnect = net.connect;
client.request = function (o) {
  sent.push({ url: o.url, timeout: o.timeout, maxRedirects: o.maxRedirects });
  assert.strictEqual(o.url.indexOf("http://192.168.1."), 0, "only ever a private address: " + o.url);
  return realRequest.call(client, Object.assign({}, o, { url: o.url.replace(ADDRESS, "http://127.0.0.1:" + fakePort).replace(/^http:\/\/192\.168\.1\.\d+:\d+/, "http://127.0.0.1:1") }));
};
net.connect = function (port, host) {
  if (host === HA_IP && port === 8123) return realConnect.call(net, fakePort, "127.0.0.1");
  return realConnect.apply(net, arguments);
};

// ---------- helpers ----------

function query(url) { var o = {}; new URL(url).searchParams.forEach(function (v, k) { o[k] = v; }); return o; }
function form(i) { return query("http://x/?" + fake.bodies[i]); }
function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function signIn() { var q = query(ha.start(ORIGIN, HA_IP).authUrl); return ha.finish({ code: "good-code", state: q.state }); }

// Signed in, with these devices chosen.
function ready(ids, fields) {
  resetFake();
  secrets.remove("homeAssistant");
  secrets.saveHomeAssistant(Object.assign({ address: ADDRESS, clientId: "http://192.168.1.77:8770/", refreshToken: "refresh-1", accessToken: "access-1", expiry: Date.now() + 1800000 }, fields || {}));
  settings.save({ homeAssistant: { tile: true, devices: (ids || ["light.sofa", "light.hall", "switch.fan"]).map(function (id) { return { id: id, name: "My " + id.split(".")[1], room: "Den" }; }) } });
  ha._restart();
}

t.test("start the fake", function () {
  resetFake();
  return new Promise(function (r) { server.listen(0, "127.0.0.1", function () { fakePort = server.address().port; r(); }); });
});

// ---------- the address ----------

t.test("address: completed, or refused without repeating it", function () {
  [["192.168.1.50", ADDRESS], ["  http://192.168.1.50 ", ADDRESS], ["HTTP://192.168.1.50:8123/", ADDRESS], ["192.168.1.50:80", "http://192.168.1.50:80"]]
    .forEach(function (c) { assert.strictEqual(ha._cleanAddress(c[0]), c[1]); });
  var bad = ["", "homeassistant.local", "http://homeassistant.local:8123", "https://192.168.1.50:8123", "8.8.8.8", "127.0.0.1", "169.254.1.1", "0.0.0.0", "192.168.1", "192.168.1.256",
    "192.168." + "01.50", "192.168.1.50:0", "192.168.1.50:65536", "192.168.1.50:", "192.168.1.50/lovelace", "http://192.168.1.50:8123/?a", "http://user@192.168.1.50", "192.168.1.50#x",
    "192.168.1.50\r\nX: y", "ftp://192.168.1.50", "[::1]", "172.32.0.1", null, undefined, 5, {}, ["192.168.1.50"]];
  return bad.reduce(function (p, v) {
    // The whole message is fixed text, so what was typed cannot be in it.
    return p.then(function () { return t.rejects(function () { return ha.start(ORIGIN, v); }, /^(Type Home Assistant's address on your home network as numbers, like 192\.168\.1\.50 or http:\/\/192\.168\.1\.50:8123, with nothing after it|Use Home Assistant's http:\/\/ address on your home network, not an https:\/\/ one)\.$/, 400); });
  }, Promise.resolve()).then(function () {
    assert.strictEqual(ha._pending.size, 0);
    return t.rejects(function () { return ha.start(null, HA_IP); }, /no network address/, 500);
  });
});

// ---------- sign-in ----------

t.test("sign-in: the address to open, then code, administrator check and tokens", function () {
  secrets.remove("homeAssistant");
  var url = ha.start(ORIGIN, HA_IP).authUrl, q = query(url);
  assert.strictEqual(url.indexOf(ADDRESS + "/auth/authorize?"), 0);
  assert.strictEqual(q.response_type, "code");
  assert.strictEqual(q.client_id, ORIGIN + "/");
  assert.strictEqual(q.redirect_uri, ORIGIN + "/oauth/homeassistant");
  assert.strictEqual(q.code_challenge_method, "S256");
  return ha.finish({ code: "good-code", state: q.state }).then(function () {
    assert.deepStrictEqual(fake.calls, ["POST /auth/token", "WS /api/websocket"]);
    var f = form(0);
    assert.strictEqual(f.grant_type, "authorization_code");
    assert.strictEqual(f.client_id, ORIGIN + "/");
    assert.strictEqual(util.b64url(util.sha256(f.code_verifier)), q.code_challenge);
    assert.strictEqual(fake.headers[0]["x-forwarded-for"], undefined);
    var s = secrets.load().homeAssistant;
    assert.deepStrictEqual(Object.keys(s).sort(), ["accessToken", "address", "clientId", "expiry", "refreshToken"]);
    assert.deepStrictEqual([s.address, s.clientId, s.refreshToken, s.accessToken], [ADDRESS, ORIGIN + "/", "refresh-2", "access-2"]);
    assert.ok(s.expiry > Date.now() + 1700000 && s.expiry <= Date.now() + 1800000);
    assert.strictEqual(settings.load().homeAssistant.tile, true);
    assert.strictEqual(secrets.stored().homeAssistant, true);
    return t.rejects(function () { return ha.finish({ code: "good-code", state: q.state }); }, /already used/, 400);
  }).then(function () { assert.strictEqual(fake.calls.length, 2, "a used link never reaches Home Assistant"); });
});

t.test("sign-in: expired, unknown, cancelled and codeless returns never reach Home Assistant", function () {
  resetFake();
  function state() { return query(ha.start(ORIGIN, HA_IP).authUrl).state; }
  var old = state();
  ha._pending.get(old).expires = Date.now() - 1;
  return t.rejects(function () { return ha.finish({ code: "good-code", state: old }); }, /expired/, 400)
    .then(function () { return t.rejects(function () { return ha.finish({ code: "good-code", state: "nope" }); }, /expired/, 400); })
    .then(function () { return t.rejects(function () { return ha.finish(); }, /expired/, 400); })
    .then(function () { return t.rejects(function () { return ha.finish({ error: "access_denied", state: state() }); }, /cancelled/, 400); })
    .then(function () { return t.rejects(function () { return ha.finish({ state: state() }); }, /did not send/, 400); })
    .then(function () {
      assert.deepStrictEqual(fake.calls, []);
      for (var i = 0; i < 9; i++) state();
      assert.strictEqual(ha._pending.size, 5, "at most five links wait at once");
    });
});

t.test("sign-in: an administrator is refused, revoked, and the earlier sign-in kept", function () {
  ready();
  fake.admin = true;
  var before = JSON.stringify(secrets.load());
  return t.rejects(signIn, /administrator.*separate user/i, 403).then(function () {
    assert.deepStrictEqual(fake.revoked, ["refresh-2"]);
    assert.strictEqual(JSON.stringify(secrets.load()), before);
    return ha.state();
  }).then(function (r) { assert.strictEqual(r.connected, true, "still working with the earlier one"); });
});

t.test("sign-in: a refused code, or a token answer of nonsense, saves nothing", function () {
  ready();
  var before = JSON.stringify(secrets.load());
  function bad(answer) {
    fake.override = function (key, req, res) { if (key !== "POST /auth/token") return false; res.writeHead(200); res.end(answer); return true; };
    return t.rejects(signIn, /did not understand/, 502);
  }
  return t.rejects(function () { return ha.finish({ code: "bad-code", state: query(ha.start(ORIGIN, HA_IP).authUrl).state }); }, /did not complete/, 502)
    .then(function () { return bad("<html>"); })
    .then(function () { return bad("[]"); })
    .then(function () { return bad("null"); })
    .then(function () { return bad(JSON.stringify({ refresh_token: { a: 1 }, access_token: "x" })); })
    .then(function () { return bad(JSON.stringify({ refresh_token: "r-new", access_token: "a\r\nX-Evil: 1" })); })
    .then(function () {
      assert.deepStrictEqual(fake.revoked, ["r-new"], "a half-made sign-in is undone");
      assert.strictEqual(JSON.stringify(secrets.load()), before);
    });
});

t.test("sign-in: signing in again replaces the sign-in and retires the old one", function () {
  ready();
  return signIn().then(function () { return wait(50); }).then(function () {
    assert.strictEqual(secrets.load().homeAssistant.refreshToken, "refresh-2");
    assert.strictEqual(secrets.load().homeAssistant.clientId, ORIGIN + "/");
    assert.deepStrictEqual(fake.revoked, ["refresh-1"]);
    secrets.saveHomeAssistant({ address: "http://192.168.1.51:8123" });
    sent = [];
    return signIn();
  }).then(function () { return wait(50); }).then(function () {
    assert.ok(sent.every(function (s) { return s.url.indexOf("192.168.1.51") < 0; }), "the old address may be another device now");
  });
});

t.test("sign-in: hostile WebSocket answers fail the sign-in and never the helper", function () {
  ready();
  ha._limits.timeout = 250;
  var before = JSON.stringify(secrets.load()), n = 0;
  var big = Buffer.alloc(300 * 1024, 65);
  var cases = {
    "not a WebSocket": function (s) { s.end("HTTP/1.1 200 OK\r\n\r\nhello"); },
    "wrong accept": function (s) { s.write("HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: nope\r\n\r\n"); },
    "endless header": function (s) { s.write(big); },
    "random bytes": function (s, say, head) { s.write(head); s.write(crypto.randomBytes(5000)); },
    "a frame said to be huge": function (s, say, head) { s.write(head); s.write(Buffer.from([0x81, 127, 255, 255, 255, 255, 0, 0, 0, 0])); },
    "endless pieces": function (s, say, head) { s.write(head); for (var i = 0; i < 3; i++) s.write(Buffer.concat([Buffer.from([0x01, 127, 0, 0, 0, 0, 0, 1, 0x90, 0]), big.slice(0, 0x19000)])); },
    "not JSON": function (s, say, head, frame) { s.write(head); s.write(frame("}{")); },
    "JSON null": function (s, say, head, frame) { s.write(head); s.write(frame("null")); },
    "a list": function (s, say, head) { s.write(head); say([{ type: "auth_required" }]); },
    "binary": function (s, say, head) { s.write(head); s.write(Buffer.from([0x82, 1, 0])); },
    "closed at once": function (s, say, head) { s.write(head); s.write(Buffer.from([0x88, 0])); },
    "dropped": function (s) { s.destroy(); },
    "silent": function () {},
    "auth_invalid": function (s, say, head) { s.write(head); say({ type: "auth_required" }); say({ type: "auth_invalid" }); },
    "auth_ok out of turn": function (s, say, head) { s.write(head); say({ type: "auth_ok" }); },
    "no result": function (s, say, head) { s.write(head); say({ type: "auth_required" }); say({ type: "auth_ok" }); say({ id: 1, type: "result", success: false }); },
    "is_admin is not a yes or no": function (s, say, head) { s.write(head); say({ type: "auth_required" }); say({ type: "auth_ok" }); say({ id: 1, type: "result", result: { is_admin: "false" } }); }
  };
  return Object.keys(cases).reduce(function (p, name) {
    return p.then(function () {
      fake.ws = cases[name]; n++;
      return t.rejects(signIn, /could not check which/, 502).catch(function (e) { throw new Error(name + ": " + e.message); });
    }).then(function () {
      assert.strictEqual(fake.revoked.length, n, name + ": revoked");
      assert.strictEqual(JSON.stringify(secrets.load()), before, name);
    });
  }, Promise.resolve()).then(function () {
    // Split into single bytes with pings between: slow, but correct.
    ha._limits.timeout = 5000;
    fake.ws = function (s, say, head, frame) {
      var ping = Buffer.from([0x89, 0]), first = Buffer.from(JSON.stringify({ type: "auth_required" }));
      var all = Buffer.concat([Buffer.from(head), ping, Buffer.from([0x01, 5]), first.slice(0, 5), ping, Buffer.from([0x80, first.length - 5]), first.slice(5),
        frame(JSON.stringify({ type: "auth_ok" })), frame(JSON.stringify({ id: 1, type: "result", success: true, result: { is_admin: false } }))]);
      var i = 0;
      s.setNoDelay(true);
      (function drip() { if (i < all.length) { s.write(all.slice(i, ++i)); setImmediate(drip); } })();
    };
    return signIn();
  }).then(function () { return wait(50); });               // the retired sign-in's own revoke
});

// ---------- reading ----------

t.test("state: signed out, and signed in with nothing chosen, ask nothing", function () {
  ready([]);
  return ha.state().then(function (r) {
    assert.deepStrictEqual(r.devices, []);
    secrets.remove("homeAssistant");
    return ha.state();
  }).then(function (r) {
    assert.deepStrictEqual(r, { connected: false });
    return t.rejects(function () { return ha.devices(); }, /not connected/, 409);
  }).then(function () { assert.deepStrictEqual(fake.calls, []); });
});

t.test("state: every kind of answer, in the saved order, one shared cached read", function () {
  ready(["switch.fan", "light.gone", "light.sofa", "light.hall", "light.off", "light.dead", "switch.odd", "light.dim"]);
  fake.states["light.off"] = light("light.off", "off", null, ["hs", "onoff"]);
  fake.states["light.dead"] = light("light.dead", "unavailable", 200);
  fake.states["switch.odd"] = plug("switch.odd", "<b>?");
  fake.states["light.dim"] = light("light.dim", "on", 1);
  fake.delay = 15;
  return Promise.all([ha.state(), ha.state(), ha.state()]).then(function (rs) {
    assert.strictEqual(rs[0], rs[1]);
    assert.ok(Math.abs(rs[0].at - Date.now()) < 2000);
    assert.deepStrictEqual(rs[0].devices.map(function (d) { return [d.id, d.state, d.dimmable, d.brightness]; }), [
      ["switch.fan", "on", false, null], ["light.gone", "missing", false, null], ["light.sofa", "on", true, 50], ["light.hall", "off", false, null],
      ["light.off", "off", true, null], ["light.dead", "unavailable", true, null], ["switch.odd", "unknown", false, null], ["light.dim", "on", true, 1]]);
    assert.deepStrictEqual(rs[0].devices[0], { id: "switch.fan", name: "My fan", room: "Den", kind: "switch", state: "on", dimmable: false, brightness: null });
    assert.strictEqual(fake.calls.length, 8, "three callers, one read");
    assert.ok(fake.most <= 4 && fake.most > 1, "at most four at once: " + fake.most);
    return ha.state();
  }).then(function () {
    assert.strictEqual(fake.calls.length, 8, "cached");
    return wait(1050);
  }).then(function () { return ha.state(); }).then(function () { assert.strictEqual(fake.calls.length, 16, "for a second"); });
});

t.test("state: more than 8 devices use one /api/states", function () {
  var ids = [];
  for (var i = 0; i < 9; i++) ids.push("switch.s" + i);
  ready(ids);
  ids.slice(1).forEach(function (id) { fake.states[id] = plug(id, "off"); });
  return ha.state().then(function (r) {
    assert.deepStrictEqual(fake.calls, ["GET /api/states"]);
    assert.strictEqual(r.devices[0].state, "missing");
    assert.strictEqual(r.devices[8].state, "off");
  });
});

t.test("state: malformed, oversized, truncated and redirected answers are a plain 502", function () {
  ready(["light.sofa"]);
  ha._limits.timeout = 300;
  function answers(fn) { fake.override = function (key, req, res) { fn(res); return true; }; return t.rejects(function () { return ha.state(); }, /^Home Assistant (did not answer|answered)/, 502); }
  return answers(function (res) { res.end("<html>"); })
    .then(function () { return answers(function (res) { res.end("[]"); }); })
    .then(function () { return answers(function (res) { res.end("{\"state\":5}"); }); })
    .then(function () { return answers(function (res) { res.end(Buffer.alloc(300 * 1024, 32)); }); })
    .then(function () { return answers(function (res) { res.writeHead(200, { "Content-Length": 500 }); res.write("{"); setTimeout(function () { res.destroy(); }, 20); }); })
    .then(function () { return answers(function (res) { res.writeHead(500); res.end(); }); })
    .then(function () {
      fake.calls = [];
      return answers(function (res) { res.writeHead(302, { Location: "http://127.0.0.1:" + fakePort + "/elsewhere" }); res.end(); });
    })
    .then(function () { assert.deepStrictEqual(fake.calls, ["GET /api/states/light.sofa"], "redirect not followed"); })
    .then(function () { return answers(function () { /* never */ }); })       // timeout
    .then(function () {
      fake.override = null;
      // Attributes of the wrong type do no harm.
      fake.states["light.sofa"] = { entity_id: "light.sofa", state: "on", attributes: { supported_color_modes: "hs", brightness: "x" } };
      return ha.state();
    }).then(function (r) {
      assert.deepStrictEqual([r.devices[0].state, r.devices[0].dimmable, r.devices[0].brightness], ["on", false, null]);
      ha._limits.timeout = 5000;
      assert.ok(sent.every(function (s) { return s.maxRedirects === 0; }));
    });
});

t.test("picker: only lights and switches, by name", function () {
  ready();
  fake.states["light.anon"] = { entity_id: "light.anon", state: "off", attributes: null };
  fake.states["light.Bad id"] = plug("light.Bad id", "on");
  fake.states.junk = 7;
  return ha.devices().then(function (d) {
    assert.deepStrictEqual(d, [
      { id: "switch.fan", name: "Fan", kind: "switch", state: "on" }, { id: "light.hall", name: "Hall", kind: "light", state: "off" },
      { id: "light.anon", name: "light.anon", kind: "light", state: "off" }, { id: "light.sofa", name: "Sofa lamp", kind: "light", state: "on" }]);
  });
});

// ---------- renewals and the stop rule ----------

t.test("renewal: one for everybody, with the client id used at sign-in", function () {
  ready(null, { expiry: Date.now() + 30000 });
  fake.delay = 10;
  return Promise.all([ha.state(), ha.devices(), ha.command({ id: "switch.fan", do: "off" })]).then(function () {
    assert.strictEqual(calls("POST /auth/token").length, 1);
    var f = form(fake.calls.indexOf("POST /auth/token"));
    assert.deepStrictEqual([f.grant_type, f.refresh_token, f.client_id], ["refresh_token", "refresh-1", "http://192.168.1.77:8770/"]);
    var s = secrets.load().homeAssistant;
    assert.deepStrictEqual([s.refreshToken, s.accessToken, s.clientId], ["refresh-1", "access-2", "http://192.168.1.77:8770/"]);
  });
});

t.test("a 401 allows one renewal and one repeat, which then works", function () {
  ready();
  delete fake.good["access-1"];
  return ha.state().then(function (r) {
    assert.strictEqual(r.devices[0].state, "on");
    assert.deepStrictEqual(fake.calls.slice(0, 3), ["GET /api/states/light.sofa", "POST /auth/token", "GET /api/states/light.sofa"]);
    assert.strictEqual(fake.calls.length, 5);
  });
});

function silentFrom(n) {
  var tries = [ha.state, ha.devices, function () { return ha.command({ id: "switch.fan", do: "on" }); }, ha.state];
  return tries.reduce(function (p, fn) { return p.then(function () { return t.rejects(fn, /Sign in again/, 409); }); }, Promise.resolve())
    .then(function () { assert.strictEqual(fake.calls.length, n, "not contacted again: " + fake.calls.join(", ")); });
}

t.test("stop: a refused renewal is the last call until the owner signs in again", function () {
  ready();
  delete fake.good["access-1"]; delete fake.refresh["refresh-1"];
  return t.rejects(function () { return ha.state(); }, /Sign in again/, 409).then(function () {
    assert.deepStrictEqual(fake.calls, ["GET /api/states/light.sofa", "POST /auth/token"]);
    assert.ok(/Sign in again/.test(ha.problem()));
    return silentFrom(2);
  }).then(function () {
    ha._restart();                                               // the helper restarts: still not one more call
    assert.ok(/Sign in again/.test(ha.problem()));
    return t.rejects(function () { return ha.state(); }, /Sign in again/, 409);
  }).then(function () {
    assert.strictEqual(fake.calls.length, 2);
  }).then(signIn).then(function () {
    assert.strictEqual(secrets.load().homeAssistant.refused, undefined);
    assert.strictEqual(ha.problem(), null);
    return ha.state();
  }).then(function (r) { assert.strictEqual(r.connected, true); });
});

t.test("stop: a second 401 after a good renewal is the last call", function () {
  ready();
  fake.override = function (key, req, res) { if (key.indexOf("/api/") < 0) return false; res.writeHead(401); res.end(); return true; };
  return t.rejects(function () { return ha.state(); }, /Sign in again/, 409).then(function () {
    assert.deepStrictEqual(fake.calls, ["GET /api/states/light.sofa", "POST /auth/token", "GET /api/states/light.sofa"]);
    return silentFrom(3);
  });
});

t.test("stop: any 403 is the last call", function () {
  ready();
  fake.override = function (key, req, res) { if (key.indexOf("/api/") < 0) return false; res.writeHead(403); res.end(); return true; };
  return t.rejects(function () { return ha.state(); }, /Sign in again/, 409).then(function () { return silentFrom(1); });
});

t.test("a renewal that gets no answer is tried again later, without spending another 401", function () {
  ready(["light.sofa"]);
  delete fake.good["access-1"];
  fake.override = function (key, req, res) { if (key !== "POST /auth/token") return false; res.writeHead(503); res.end(); return true; };
  return t.rejects(function () { return ha.state(); }, /did not answer/, 502).then(function () {
    return t.rejects(function () { return ha.state(); }, /did not answer/, 502);
  }).then(function () {
    assert.deepStrictEqual(fake.calls, ["GET /api/states/light.sofa", "POST /auth/token", "POST /auth/token"]);
    fake.override = null;
    return ha.state();
  }).then(function (r) { assert.strictEqual(r.devices[0].state, "on"); });
});

t.test("a renewal that lands after a disconnect does not bring the sign-in back", function () {
  ready(null, { expiry: 0 });
  fake.delay = 40;
  var p = t.rejects(function () { return ha.state(); }, /Sign in again|not connected/, 409);
  return wait(10).then(function () { return Promise.all([p, ha.disconnect()]); }).then(function () {
    assert.strictEqual(secrets.load().homeAssistant, undefined);
    assert.deepStrictEqual(calls("GET "), []);
  });
});

// ---------- commands ----------

t.test("commands: on, off and brightness become Home Assistant's services", function () {
  ready();
  var cases = [
    [{ id: "light.sofa", do: "on" }, "POST /api/services/light/turn_on", { entity_id: "light.sofa" }],
    [{ id: "light.sofa", do: "off" }, "POST /api/services/light/turn_off", { entity_id: "light.sofa" }],
    [{ id: "light.sofa", do: "brightness", percent: 30 }, "POST /api/services/light/turn_on", { entity_id: "light.sofa", brightness_pct: 30 }],
    [{ id: "switch.fan", do: "on" }, "POST /api/services/switch/turn_on", { entity_id: "switch.fan" }],
    [{ id: "switch.fan", do: "off" }, "POST /api/services/switch/turn_off", { entity_id: "switch.fan" }]];
  return cases.reduce(function (p, c) {
    return p.then(function () { return ha.command(c[0]); }).then(function (r) {
      assert.deepStrictEqual(r, { ok: true });
      assert.strictEqual(fake.calls[fake.calls.length - 2], "GET /api/states/" + c[0].id, "looks first");
      assert.strictEqual(fake.calls[fake.calls.length - 1], c[1]);
      assert.deepStrictEqual(JSON.parse(fake.bodies[fake.bodies.length - 1]), c[2]);
    });
  }, Promise.resolve()).then(function () { return ha.state(); }).then(function () {
    var n = fake.calls.length;
    return ha.command({ id: "switch.fan", do: "on" }).then(function () { return ha.state(); }).then(function () {
      assert.strictEqual(fake.calls.length, n + 2 + 3, "a command empties the read cache");
    });
  });
});

t.test("commands: unlisted, bad, unavailable, missing and undimmable are refused before any service call", function () {
  ready(["light.sofa", "light.hall", "switch.fan", "light.dead", "light.gone"]);
  fake.states["light.dead"] = light("light.dead", "unavailable", null);
  function no(body, re, status) { return function () { return t.rejects(function () { return ha.command(body); }, re, status); }; }
  var early = [
    no({ id: "light.other", do: "on" }, /not on this TV's list/, 403), no({ id: "lock.door", do: "on" }, /not on this TV's list/, 403),
    no({ id: "light.sofa/../../config", do: "on" }, /not on this TV's list/, 403),
    no({ id: "switch.fan", do: "brightness", percent: 50 }, /A switch takes: on, off/, 400),
    no({ id: "light.sofa", do: "toggle" }, /A light takes/, 400), no({ id: "light.sofa", do: "constructor" }, /A light takes/, 400), no({ id: "light.sofa" }, /A light takes/, 400),
    no({ id: "light.sofa", do: "on", percent: 5 }, /Unknown field/, 400), no({ id: "light.sofa", do: "brightness" }, /whole number from 1 to 100/, 400),
    no({ id: "light.sofa", do: "brightness", percent: 0 }, /1 to 100/, 400), no({ id: "light.sofa", do: "brightness", percent: 101 }, /1 to 100/, 400),
    no({ id: "light.sofa", do: "brightness", percent: 5.5 }, /1 to 100/, 400), no({ id: "light.sofa", do: "brightness", percent: "50" }, /1 to 100/, 400),
    no({ do: "on" }, /Send a command/, 400), no(null, /Send a command/, 400), no([], /Send a command/, 400)];
  return early.reduce(function (p, fn) { return p.then(fn); }, Promise.resolve()).then(function () { assert.deepStrictEqual(fake.calls, []); })
    .then(no({ id: "light.dead", do: "on" }, /not available/, 409)).then(no({ id: "light.gone", do: "on" }, /no longer has/, 409))
    .then(no({ id: "light.hall", do: "brightness", percent: 50 }, /cannot be dimmed/, 400))
    .then(function () { assert.deepStrictEqual(calls("POST"), []); });
});

t.test("commands: two for one device never overlap and keep their order", function () {
  ready(["light.sofa"]);
  fake.delay = 20;
  return Promise.all([ha.command({ id: "light.sofa", do: "off" }), ha.command({ id: "light.sofa", do: "on" })]).then(function () {
    assert.deepStrictEqual(fake.calls, ["GET /api/states/light.sofa", "POST /api/services/light/turn_off", "GET /api/states/light.sofa", "POST /api/services/light/turn_on"]);
    assert.strictEqual(fake.most, 1);
  });
});

t.test("commands: a timeout is a 502 and leaves the next read fresh", function () {
  ready(["light.sofa"]);
  ha._limits.timeout = 200;
  return ha.state().then(function () {
    fake.override = function (key) { return key.indexOf("POST /api/services") === 0; };       // never answers
    return t.rejects(function () { return ha.command({ id: "light.sofa", do: "off" }); }, /did not answer/, 502);
  }).then(function () {
    ha._limits.timeout = 5000;
    fake.states["light.sofa"].state = "off";
    return ha.state();
  }).then(function (r) { assert.strictEqual(r.devices[0].state, "off"); });
});

// ---------- through the helper's own server ----------

var helper, cookie, answers = [];
function req(method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    var h = {};
    if (p.indexOf("/api/local/") === 0) { if (!opts.noKey) h["X-TeleDash-Local"] = fs.readFileSync(path.join(process.env.TELEDASH_DATA, "local.token"), "utf8").trim(); }
    else if (!opts.anon) { h.Cookie = "td_session=" + cookie; if (!opts.noHeader) h["X-TeleDash"] = "1"; }
    var r = http.request({ host: "127.0.0.1", port: helper.address().port, path: p, method: method, headers: h }, function (res) {
      var text = "";
      res.on("data", function (c) { text += c; });
      res.on("end", function () {
        var json = null;
        try { json = JSON.parse(text); } catch (e) { /* a page */ }
        if (p !== "/api/homeassistant/start") answers.push(text + JSON.stringify(res.headers));
        resolve({ status: res.statusCode, headers: res.headers, json: json, text: text });
      });
    });
    r.on("error", reject);
    if (opts.body !== undefined) r.write(JSON.stringify(opts.body));
    r.end();
  });
}

t.test("server: sign-in to disconnect over HTTP, with no token or address in any answer or log line", function () {
  var logged = [], realLog = console.log, state;
  resetFake();
  fake.good = {}; fake.refresh = {};
  secrets.remove("homeAssistant");
  settings.save({ homeAssistant: { tile: false, devices: [] } });
  ha._restart();
  helper = http.createServer(require("../server").handle);
  cookie = session.newSession().token;
  console.log = function () { logged.push(Array.prototype.join.call(arguments, " ")); };
  function start() { return req("POST", "/api/homeassistant/start", { body: { address: HA_IP } }).then(function (r) { state = query(r.json.authUrl).state; return r; }); }
  function back(code) { return req("GET", "/oauth/homeassistant?code=" + code + "&state=" + state, { anon: true }); }
  function status() { return req("GET", "/api/status").then(function (r) { return r.json; }); }

  return new Promise(function (r) { helper.listen(0, "127.0.0.1", r); }).then(function () {
    return req("GET", "/api/local/state", { noKey: true });           // also creates the key file
  }).then(function () {
    return Promise.all([
      req("GET", "/api/local/homeassistant", { noKey: true }), req("POST", "/api/local/homeassistant", { noKey: true, body: {} }),
      req("GET", "/api/homeassistant/devices", { anon: true }), req("POST", "/api/homeassistant/start", { anon: true, body: { address: HA_IP } }),
      req("POST", "/api/homeassistant/start", { noHeader: true, body: { address: HA_IP } }), req("DELETE", "/api/secrets/homeAssistant", { noHeader: true }),
      req("POST", "/api/secrets", { body: { homeAssistant: { address: ADDRESS, refreshToken: "x" } } }),
      req("POST", "/api/homeassistant/start", { body: { address: "https://ha.example.com" } }), req("POST", "/api/homeassistant/start", { body: null })]);
  }).then(function (rs) {
    assert.deepStrictEqual(rs.map(function (r) { return r.status; }), [403, 403, 401, 401, 403, 403, 400, 400, 400]);
    return req("GET", "/api/local/homeassistant");
  }).then(function (r) {
    assert.deepStrictEqual(r.json, { connected: false });
    assert.strictEqual(r.headers["access-control-allow-origin"], "*");
    fake.admin = true;
    return start();
  }).then(function () { return back("good-code"); }).then(function (r) {
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.headers.location, "/setup?homeassistant=error");
    return status();
  }).then(function (s) {
    assert.ok(/administrator/.test(s.homeAssistant.lastError));
    assert.strictEqual(s.stored.homeAssistant, false);
    fake.admin = false;
    return start();
  }).then(status).then(function (s) {
    assert.strictEqual(s.homeAssistant.lastError, null);
    return back("good-code");
  }).then(function (r) {
    assert.strictEqual(r.headers.location, "/setup?homeassistant=ok");
    return status();
  }).then(function (s) {
    assert.deepStrictEqual([s.stored.homeAssistant, s.connected.homeAssistant, s.homeAssistant], [true, true, { lastError: null }]);
    return req("GET", "/api/homeassistant/devices");
  }).then(function (r) {
    assert.deepStrictEqual(r.json.map(function (d) { return d.id; }), ["switch.fan", "light.hall", "light.sofa"]);
    return req("PUT", "/api/settings", { body: { homeAssistant: { devices: [{ id: "light.sofa", name: "Lamp", room: "" }] } } });
  }).then(function (r) {
    assert.strictEqual(r.json.homeAssistant.tile, true);
    return req("GET", "/api/local/homeassistant");
  }).then(function (r) {
    assert.strictEqual(r.json.devices[0].name, "Lamp");
    return req("PUT", "/api/settings", { body: { homeAssistant: { devices: [{ id: "light.sofa", name: "Big lamp", room: "Den" }] } } });
  }).then(function () { return req("GET", "/api/local/homeassistant"); }).then(function (r) {
    assert.strictEqual(r.json.devices[0].name, "Big lamp", "a settings change shows at once");
    return Promise.all([req("POST", "/api/local/homeassistant", { body: { id: "light.sofa", do: "on" } }), req("POST", "/api/local/homeassistant", { body: { id: "switch.fan", do: "on" } }),
      req("POST", "/api/local/homeassistant", { body: "on" })]);
  }).then(function (rs) {
    assert.deepStrictEqual(rs.map(function (r) { return r.status; }), [200, 403, 400]);
    // Home Assistant refuses the sign-in: the setup page can say so.
    fake.refresh = {}; fake.good = {};
    ha.clearStateCache();
    return req("GET", "/api/local/homeassistant");
  }).then(function (r) {
    assert.strictEqual(r.status, 409);
    return status();
  }).then(function (s) {
    assert.ok(/Sign in again/.test(s.homeAssistant.lastError));
    fake.revoked = [];
    return req("DELETE", "/api/secrets/homeAssistant");
  }).then(function (r) {
    assert.deepStrictEqual(r.json, { ok: true, revoked: true });
    assert.strictEqual(fake.revoked.length, 1);
    assert.strictEqual(secrets.load().homeAssistant, undefined);
    assert.deepStrictEqual(settings.load().homeAssistant, { tile: false, devices: [{ id: "light.sofa", name: "Big lamp", room: "Den" }] }, "devices kept, tile hidden");
    return status();
  }).then(function (s) {
    assert.deepStrictEqual([s.stored.homeAssistant, s.homeAssistant.lastError], [false, null]);
    // Home Assistant is off: disconnecting still forgets, and says the other half did not happen.
    secrets.saveHomeAssistant({ address: "http://192.168.1.51:8123", clientId: "x", refreshToken: "refresh-9", accessToken: "access-9", expiry: Date.now() + 1800000 });
    return Promise.all([req("GET", "/api/local/homeassistant"), req("GET", "/api/homeassistant/devices")]);
  }).then(function (rs) {
    assert.deepStrictEqual(rs.map(function (r) { return r.status; }), [502, 502]);
    return req("DELETE", "/api/secrets/homeAssistant");
  }).then(function (r) {
    assert.deepStrictEqual(r.json, { ok: true, revoked: false });
    assert.strictEqual(secrets.load().homeAssistant, undefined);
    answers.concat(logged).forEach(function (text) {
      assert.ok(!/192\.168\.1\.5[01]|access-\d|refresh-\d|good-code/.test(text), "leaked in: " + text);
    });
    assert.ok(answers.length > 20);
  }).then(function () { console.log = realLog; }, function (e) { console.log = realLog; throw e; });
});

t.run();
