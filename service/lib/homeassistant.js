"use strict";
// Home Assistant: sign-in with its own login page (authorization code + PKCE, no client to
// register), the state of the devices chosen on the setup page, and switching or dimming them
// (CONTRACT.md "Home Assistant").
// Two rules shape this file:
//   - The tokens and the address stay in secrets.json. No error message or log line carries either.
//   - Home Assistant can ban an address after a few failed logins, so a refused sign-in is never
//     retried blindly: one renewal, one repeat, then nothing until the owner signs in again.
var net = require("net");
var crypto = require("crypto");
var util = require("./util");
var http = require("./http");
var tv = require("./tv");
var secrets = require("./secrets");
var settings = require("./settings");
var inspector = require("./inspector");        // for its WebSocket framing only

var PENDING_MS = 10 * 60 * 1000;
var CACHE_MS = 1000;
var ONE_BY_ONE = 8;                            // up to this many devices are read one at a time
var AT_ONCE = 4;
var MAX_ONE = 256 * 1024;                      // bytes accepted for one device, a token, a command
var MAX_ALL = 8 * 1024 * 1024;                 // and for every device in a large home
var limits = { timeout: 5000 };                // the tests shorten it

// ---------- the kinds of device ----------

function wholePercent(v) { return typeof v === "number" && v >= 1 && v <= 100 && Math.floor(v) === v; }

// supported_color_modes lists how a light can be driven; "onoff" is the only one without brightness.
function canDim(attrs) {
  var modes = attrs.supported_color_modes;
  return Array.isArray(modes) && modes.some(function (m) { return m !== "onoff"; });
}

var ON = { service: "turn_on" };
var OFF = { service: "turn_off" };

// One entry per kind (the part of a device's id before the dot, which is also the Home Assistant
// domain its services live in). To add a kind, add it here and to DEVICE_ID in settings.js.
//   dimmable(attributes)  can its brightness be set?
//   commands              what "do" may be, each with the Home Assistant service it calls and, when
//                         it takes more than the id: the fields allowed, data(body) turning them
//                         into the service's own (null when they are wrong) and the help to answer
//                         with then; needsDim refuses devices that cannot dim.
var KINDS = {
  light: {
    dimmable: canDim,
    commands: {
      on: ON,
      off: OFF,
      brightness: {
        service: "turn_on", needsDim: true, fields: ["percent"],
        data: function (body) { return wholePercent(body.percent) ? { brightness_pct: body.percent } : null; },
        help: "brightness needs percent (a whole number from 1 to 100)."
      }
    }
  },
  switch: {
    dimmable: function () { return false; },
    commands: { on: ON, off: OFF }
  }
};

function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

function kindOf(id) {
  var m = typeof id === "string" && id.length <= 120 ? /^([a-z_]+)\.[a-z0-9_]+$/.exec(id) : null;
  return m && has(KINDS, m[1]) ? m[1] : null;
}

// ---------- memory ----------

var pending = new Map();                       // state nonce -> { verifier, address, clientId, expires }
var signIn = 0;                                // goes up with every sign-in and disconnect; work begun under an older one is dropped
var stopped = false;                           // Home Assistant refused this sign-in: leave it alone
var refusedToken = null;                       // the access token that last got a 401
var renewing = null;
var stateCache = null;                         // { at, value }
var stateInFlight = null;
var stateGen = 0;                              // keeps a read begun before a change out of the cache

function clearStateCache() {
  stateCache = null;
  stateInFlight = null;
  stateGen++;
}

function newSignIn() {
  signIn++;
  stopped = false;
  refusedToken = null;
  renewing = null;
  clearStateCache();
}

// ---------- errors ----------

function notConnected() { return util.httpError(409, "Home Assistant is not connected. Sign in on the setup page."); }
function signInAgain() { return util.httpError(409, "Home Assistant no longer accepts this TV's sign-in. Sign in again on the setup page."); }
function noAnswer() { return util.httpError(502, "Home Assistant did not answer. Check that it is running and on the same network as the TV."); }
function oddAnswer() { return util.httpError(502, "Home Assistant answered in a way the TV did not understand."); }

// ---------- the address ----------

// "http://192.168.1.50:8123" from what the owner typed, or a plain-English 400 that does not repeat it.
function cleanAddress(v) {
  var m = typeof v === "string" ? /^(?:http:\/\/)?((?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3})(?::(\d{1,5}))?\/?$/i.exec(v.trim()) : null;
  if (typeof v === "string" && /^\s*https:/i.test(v)) {
    throw util.httpError(400, "Use Home Assistant's http:// address on your home network, not an https:// one.");
  }
  var port = m && m[2] !== undefined ? parseInt(m[2], 10) : 8123;
  var ok = m && port >= 1 && port <= 65535 && tv.isPrivate(m[1]) &&
    m[1].split(".").every(function (n) { return parseInt(n, 10) <= 255; });
  if (!ok) throw util.httpError(400, "Type Home Assistant's address on your home network as numbers, like 192.168.1.50 or http://192.168.1.50:8123, with nothing after it.");
  return "http://" + m[1] + ":" + port;
}

// ---------- requests ----------

// Printable ASCII only: a token is copied into a request header.
function isToken(v) { return typeof v === "string" && /^[\x21-\x7e]{1,4096}$/.test(v); }

function parse(buf) { try { return JSON.parse(buf.toString("utf8")); } catch (e) { return null; } }

// -> { status, data }. No redirects are followed: a token must never travel to another address.
function send(opts, maxBytes) {
  opts.timeout = limits.timeout;
  opts.maxRedirects = 0;
  opts.maxBytes = maxBytes || MAX_ONE;
  return http.request(opts).then(function (r) {
    return { status: r.status, data: parse(r.body) };
  }, function () { throw noAnswer(); });        // lib/http's own messages name the host
}

function postForm(address, path, fields) {
  return send({
    url: address + path, method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: http.form(fields)
  });
}

// Asks Home Assistant to forget a refresh token (which ends its access tokens too). Never fails;
// resolves false when Home Assistant did not confirm.
function revoke(address, refreshToken) {
  return postForm(address, "/auth/revoke", { token: refreshToken }).then(function (r) {
    return r.status >= 200 && r.status <= 299;
  }, function () { return false; });
}

function tokenFields(t) {
  var life = Number(t.expires_in);
  if (!(life > 0 && life <= 86400)) life = 1800;
  return { accessToken: t.access_token, expiry: Date.now() + life * 1000 };
}

// ---------- sign-in ----------

function prune() {
  var now = Date.now();
  pending.forEach(function (v, k) { if (v.expires <= now) pending.delete(k); });
  while (pending.size > 5) pending.delete(pending.keys().next().value);   // oldest first
}

// origin: "http://<tv-ip>:<port>". Home Assistant takes any client id that is a web address, and
// allows a return address with the same scheme, host and port.
function start(origin, address) {
  address = cleanAddress(address);
  if (!origin) throw util.httpError(500, "The TV has no network address to return to. Check its network connection.");
  var state = util.randomToken(16);
  var verifier = util.randomToken(32);                           // 43 characters, as PKCE wants
  var clientId = origin + "/";
  pending.set(state, { verifier: verifier, address: address, clientId: clientId, redirectUri: origin + "/oauth/homeassistant", expires: Date.now() + PENDING_MS });
  prune();
  return {
    authUrl: address + "/auth/authorize?" + http.form({
      response_type: "code", client_id: clientId, redirect_uri: origin + "/oauth/homeassistant",
      state: state, code_challenge: util.b64url(util.sha256(verifier)), code_challenge_method: "S256"
    })
  };
}

// Is the owner of this access token an administrator? Only the WebSocket API says. Resolves true
// or false; rejects when Home Assistant gives no clear answer. One short conversation, bounded in
// time and size. Everything here runs inside socket events, where an uncaught error would take
// the whole helper down, so all of it is guarded.
function isAdmin(address, token) {
  return new Promise(function (resolve, reject) {
    var m = /^http:\/\/([\d.]+):(\d+)$/.exec(address);
    var key = crypto.randomBytes(16).toString("base64");
    var accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    var buf = Buffer.alloc(0), received = 0, open = false, step = 0, parts = [], done = false;
    var socket = net.connect(Number(m[2]), m[1]);
    var timer = setTimeout(function () { finish(null); }, limits.timeout);

    function finish(answer) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (typeof answer === "boolean") resolve(answer);
      else reject(util.httpError(502, "The TV could not check which Home Assistant user signed in. Try again."));
    }
    function say(obj) { socket.write(inspector._encodeFrame(1, Buffer.from(JSON.stringify(obj), "utf8"))); }

    // auth_required -> our token -> auth_ok -> our question -> the answer.
    function heard(msg) {
      if (!util.isObject(msg)) return finish(null);
      if (step === 0 && msg.type === "auth_required") { step = 1; return say({ type: "auth", access_token: token }); }
      if (step === 1 && msg.type === "auth_ok") { step = 2; return say({ id: 1, type: "auth/current_user" }); }
      if (step === 2 && msg.type === "result" && msg.id === 1) return finish(util.isObject(msg.result) ? msg.result.is_admin : null);
      finish(null);                                              // auth_invalid, or nothing we know
    }

    function read(chunk) {
      received += chunk.length;
      if (received > MAX_ONE) return finish(null);
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        var end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        var head = buf.slice(0, end).toString("binary");         // not "latin1": Node 0.12 lacks that name
        if (!/^HTTP\/1\.1 101/.test(head) || head.toLowerCase().indexOf(("sec-websocket-accept: " + accept).toLowerCase()) < 0) return finish(null);
        buf = buf.slice(end + 4);                                // the first message may be here already
        open = true;
      }
      var out = inspector._decodeFrames(buf);
      buf = out.rest;
      for (var i = 0; i < out.frames.length && !done; i++) {
        var f = out.frames[i];
        if (f.opcode === 9) { socket.write(inspector._encodeFrame(10, f.payload)); continue; }   // ping -> pong
        if (f.opcode === 10) continue;
        if (f.opcode > 1) return finish(null);                   // closed, or not text
        parts.push(f.payload);
        if (!f.fin) continue;
        var msg = parse(Buffer.concat(parts));
        parts = [];
        heard(msg);
      }
    }

    socket.on("error", function () { finish(null); });
    socket.on("close", function () { finish(null); });
    socket.on("connect", function () {
      socket.write("GET /api/websocket HTTP/1.1\r\nHost: " + m[1] + ":" + m[2] + "\r\nUpgrade: websocket\r\n" +
        "Connection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n");
    });
    socket.on("data", function (chunk) {
      if (done) return;
      try { read(chunk); } catch (e) { finish(null); }
    });
  });
}

// Completes sign-in from /oauth/homeassistant?code&state. The state is single use. Nothing is
// saved, and an earlier sign-in stays as it was, unless every step succeeds.
function finish(query) {
  query = query || {};
  var entry = typeof query.state === "string" ? pending.get(query.state) : null;
  if (entry) pending.delete(query.state);
  if (!entry || entry.expires <= Date.now()) {
    var stray = util.httpError(400, "This sign-in link has expired or was already used. Start again from the setup page.");
    stray.stray = true;                                          // anyone can open this address: not worth remembering
    return Promise.reject(stray);
  }
  if (query.error) return Promise.reject(util.httpError(400, query.error === "access_denied" ? "Home Assistant sign-in was cancelled." : "Home Assistant reported a problem with the sign-in."));
  if (!isToken(query.code)) return Promise.reject(util.httpError(400, "Home Assistant did not send a sign-in code."));

  return postForm(entry.address, "/auth/token", {
    grant_type: "authorization_code", code: query.code, client_id: entry.clientId,
    redirect_uri: entry.redirectUri, code_verifier: entry.verifier
  }).then(function (r) {
    if (r.status < 200 || r.status > 299) throw util.httpError(502, "Home Assistant did not complete the sign-in. Try again, and check that the TV's user is active.");
    var t = r.data;
    if (!util.isObject(t) || !isToken(t.refresh_token)) throw oddAnswer();
    function undo(e) { return revoke(entry.address, t.refresh_token).then(function () { throw e; }); }
    if (!isToken(t.access_token)) return undo(oddAnswer());

    return isAdmin(entry.address, t.access_token).then(function (admin) {
      if (admin) throw util.httpError(403, "That is a Home Assistant administrator. Create a separate user for the TV with Administrator off, and sign in as that user.");
    }).then(function () {
      var before = secrets.load().homeAssistant || {};
      secrets.saveHomeAssistant(Object.assign({
        address: entry.address, clientId: entry.clientId, refreshToken: t.refresh_token, refused: undefined
      }, tokenFields(t)));
      newSignIn();
      settings.save({ homeAssistant: { tile: true } });
      // The sign-in this one replaces is of no more use to anyone. Only at the same address: at
      // another one the old address may belong to a different device by now.
      if (before.refreshToken && before.address === entry.address && before.refreshToken !== t.refresh_token) revoke(before.address, before.refreshToken);
    }, undo);
  });
}

// Forgets the sign-in at once, then asks Home Assistant to do the same. Resolves whether it did.
function disconnect() {
  var c = secrets.load().homeAssistant || {};
  secrets.remove("homeAssistant");
  newSignIn();
  if (!c.refreshToken || !c.address) return Promise.resolve(true);
  return revoke(c.address, c.refreshToken);
}

// ---------- calls with the sign-in ----------

function credentials() {
  var c = secrets.load().homeAssistant;
  return util.isObject(c) && c.refreshToken && c.address ? c : null;
}

// Home Assistant said no: leave it alone until the owner signs in again. Kept in secrets.json too,
// so that restarts do not each spend another failed login: a few of those can get the TV banned.
function refuse(mine) {
  if (mine === signIn && credentials()) {
    stopped = true;
    clearStateCache();
    try { secrets.saveHomeAssistant({ refused: true }); } catch (e) {}   // memory still holds it
  }
  return signInAgain();
}
function halted() { var c = credentials(); return stopped || !!(c && c.refused); }

// Concurrent callers share one renewal.
function renew(c) {
  if (renewing) return renewing;
  var mine = signIn;
  var p = postForm(c.address, "/auth/token", { grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.clientId }).then(function (r) {
    if (mine !== signIn) throw signInAgain();                    // signed out or in again meanwhile: save nothing
    if (r.status === 400 || r.status === 401 || r.status === 403) throw refuse(mine);
    if (r.status < 200 || r.status > 299) throw noAnswer();
    if (!util.isObject(r.data) || !isToken(r.data.access_token)) throw oddAnswer();
    secrets.saveHomeAssistant(Object.assign({}, c, tokenFields(r.data)));
    refusedToken = null;
    return r.data.access_token;
  });
  renewing = p;
  function clear() { if (renewing === p) renewing = null; }
  p.then(clear, clear);
  return p;
}

// Home Assistant's REST API -> { status, data } for 2xx and 404.
function call(method, path, body, maxBytes) {
  var mine = signIn;
  function attempt(repeated) {
    var c = credentials();
    if (!c) return Promise.reject(notConnected());
    if (halted() || mine !== signIn) return Promise.reject(signInAgain());
    var fresh = isToken(c.accessToken) && c.accessToken !== refusedToken && c.expiry > Date.now() + 60000;
    return (fresh ? Promise.resolve(c.accessToken) : renew(c)).then(function (token) {
      if (halted() || mine !== signIn) throw signInAgain();
      var opts = { url: c.address + path, method: method, headers: { Authorization: "Bearer " + token, Accept: "application/json" } };
      if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
      return send(opts, maxBytes).then(function (r) {
        if (r.status === 403 || (r.status === 401 && repeated)) throw refuse(mine);
        if (r.status === 401) { refusedToken = token; return attempt(true); }
        if (r.status === 404 || (r.status >= 200 && r.status <= 299)) return r;
        throw util.httpError(502, "Home Assistant answered with an error (HTTP " + r.status + ").");
      });
    });
  }
  return attempt(false);
}

// ---------- reading ----------

// The chosen devices, as saved: the allowlist.
function chosen() {
  return settings.load().homeAssistant.devices.filter(function (d) { return util.isObject(d) && kindOf(d.id); });
}

function oneState(id) {
  return call("GET", "/api/states/" + id).then(function (r) {
    if (r.status === 404) return null;
    if (!util.isObject(r.data) || typeof r.data.state !== "string") throw oddAnswer();
    return r.data;
  });
}

function allStates() {
  return call("GET", "/api/states", null, MAX_ALL).then(function (r) {
    if (!Array.isArray(r.data)) throw oddAnswer();
    return r.data.filter(function (s) { return util.isObject(s) && typeof s.entity_id === "string" && typeof s.state === "string"; });
  });
}

// Up to 8 devices one by one, at most 4 at once. The first goes alone: if the sign-in has been
// refused, that is one failed login in Home Assistant's eyes instead of four.
function readFew(ids) {
  var out = [], next = 1, failed = false;
  function lane() {
    if (failed || next >= ids.length) return Promise.resolve();
    var i = next++;
    return oneState(ids[i]).then(function (s) { out[i] = s; return lane(); }, function (e) { failed = true; throw e; });
  }
  return oneState(ids[0]).then(function (s) {
    out[0] = s;
    var lanes = [];
    for (var n = 0; n < AT_ONCE; n++) lanes.push(lane());
    return Promise.all(lanes);
  }).then(function () { return out; });
}

function readMany(ids) {
  return allStates().then(function (list) {
    var byId = Object.create(null);
    list.forEach(function (s) { byId[s.entity_id] = s; });
    return ids.map(function (id) { return byId[id] || null; });
  });
}

function plainState(s) {
  if (!s) return "missing";
  return s.state === "on" || s.state === "off" || s.state === "unavailable" ? s.state : "unknown";
}

function view(d, s) {
  var kind = kindOf(d.id), attrs = s && util.isObject(s.attributes) ? s.attributes : {};
  var state = plainState(s), dimmable = KINDS[kind].dimmable(attrs), raw = attrs.brightness;
  return {
    id: d.id, name: d.name, room: d.room || "", kind: kind, state: state, dimmable: dimmable,
    brightness: dimmable && state === "on" && typeof raw === "number" && isFinite(raw)
      ? Math.max(1, Math.min(100, Math.round(raw / 255 * 100))) : null           // Home Assistant counts 0-255
  };
}

// Cached for 1 s; concurrent callers share one read.
function state() {
  if (!credentials()) return Promise.resolve({ connected: false });
  if (halted()) return Promise.reject(signInAgain());
  var now = Date.now();
  if (stateCache && now >= stateCache.at && now - stateCache.at < CACHE_MS) return Promise.resolve(stateCache.value);
  if (stateInFlight) return stateInFlight;

  var gen = stateGen, devices = chosen(), ids = devices.map(function (d) { return d.id; });
  var read = !ids.length ? Promise.resolve([]) : ids.length > ONE_BY_ONE ? readMany(ids) : readFew(ids);
  var p = read.then(function (states) {
    var value = { connected: true, at: Date.now(), devices: devices.map(function (d, i) { return view(d, states[i]); }) };
    if (stateInFlight === p) stateInFlight = null;
    if (gen === stateGen) stateCache = { at: value.at, value: value };
    return value;
  }, function (e) {
    if (stateInFlight === p) stateInFlight = null;
    throw e;
  });
  stateInFlight = p;
  return p;
}

// Every device of a kind we can control, for choosing on the setup page.
function devices() {
  return allStates().then(function (list) {
    return list.filter(function (s) { return kindOf(s.entity_id); }).map(function (s) {
      var name = util.isObject(s.attributes) ? s.attributes.friendly_name : null;
      name = typeof name === "string" ? name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "";
      return { id: s.entity_id, name: name || s.entity_id, kind: kindOf(s.entity_id), state: plainState(s) };
    }).sort(function (a, b) { return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.id < b.id ? -1 : 1); });
  });
}

// ---------- commands ----------

// One at a time for each device, in the order they came, so two quick presses cannot swap places.
var lastCommand = {};                          // id -> the promise of its latest command
function command(body) {
  var id = util.isObject(body) && typeof body.id === "string" ? "$" + body.id : "";
  function run() { return obey(body); }
  var p = has(lastCommand, id) ? lastCommand[id].then(run, run) : run();
  lastCommand[id] = p;
  function clear() { if (lastCommand[id] === p) delete lastCommand[id]; }
  p.then(clear, clear);
  return p;
}

function obey(body) {
  var id, kind, cmd, data = {};
  try {
    if (!util.isObject(body) || typeof body.id !== "string") throw util.httpError(400, "Send a command such as {\"id\": \"light.example\", \"do\": \"on\"}.");
    id = body.id;
    if (!chosen().some(function (d) { return d.id === id; })) throw util.httpError(403, "That device is not on this TV's list. Add it on the setup page first.");
    kind = kindOf(id);
    cmd = typeof body.do === "string" && has(KINDS[kind].commands, body.do) ? KINDS[kind].commands[body.do] : null;
    if (!cmd) throw util.httpError(400, "A " + kind + " takes: " + Object.keys(KINDS[kind].commands).join(", ") + ".");
    Object.keys(body).forEach(function (k) {
      if (k !== "id" && k !== "do" && (cmd.fields || []).indexOf(k) < 0) throw util.httpError(400, "Unknown field: " + k);
    });
    if (cmd.data) data = cmd.data(body);
    if (!data) throw util.httpError(400, cmd.help);
  } catch (e) {
    return Promise.reject(e);
  }

  // Home Assistant answers 200 for a device that is gone or offline, so look first.
  return oneState(id).then(function (s) {
    var now = plainState(s);
    if (now === "missing") throw util.httpError(409, "Home Assistant no longer has this device.");
    if (now === "unavailable") throw util.httpError(409, "This device is not available right now.");
    if (cmd.needsDim && !KINDS[kind].dimmable(util.isObject(s.attributes) ? s.attributes : {})) throw util.httpError(400, "This " + kind + " cannot be dimmed.");
    return call("POST", "/api/services/" + kind + "/" + cmd.service, Object.assign({ entity_id: id }, data), MAX_ALL).then(function (r) {
      clearStateCache();
      if (r.status === 404) throw util.httpError(502, "Home Assistant could not do that.");
      return { ok: true };
    }, function (e) {
      clearStateCache();                                         // it may have worked all the same
      throw e;
    });
  });
}

// What the setup page should say went wrong since the sign-in, or null.
function problem() { return halted() && credentials() ? signInAgain().message : null; }

module.exports = {
  start: start, finish: finish, disconnect: disconnect,
  state: state, devices: devices, command: command, problem: problem,
  clearStateCache: clearStateCache,
  _cleanAddress: cleanAddress, _limits: limits, _pending: pending, _restart: newSignIn
};
