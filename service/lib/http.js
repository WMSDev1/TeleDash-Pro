"use strict";
// A small HTTP(S) client: overall timeout, at most 3 redirects, a size limit on the answer.
// Errors carry plain-English messages that never include the address (it may be a secret link).
var http = require("http");
var https = require("https");
var fs = require("fs");
var os = require("os");
var path = require("path");
var child = require("child_process");
var URL = require("url").URL;           // a global only from Node 10
var util = require("./util");
var ISRG_ROOT_X1 = require("./isrg-root-x1");   // Let's Encrypt root, missing from Node 0.12's built-in bundle

var SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

// Trusted roots for HTTPS (CONTRACT.md "webOS 4"). Node 0.12's built-in root list predates Let's
// Encrypt, so a direct handshake to a Let's Encrypt host (api.open-meteo.com) fails on the old TV.
// Setting `ca` REPLACES the built-ins rather than adding to them, so we build a superset: the TV's
// own system bundle (every usual root, the same file curl reads) plus ISRG Root X1 pinned in the
// module beside this one, so open-meteo is trusted even on a TV whose system bundle was never patched.
// We only set `ca` when that system bundle is present (i.e. on a TV/Linux); off it (a Mac dev box)
// there is none, so `ca` stays unset and Node keeps its built-in roots.
var CA = (function () {
  var sys;
  try { sys = fs.readFileSync(SYSTEM_BUNDLE, "utf8"); } catch (e) { return null; }
  if (sys.length < 50000) return null;              // not a real bundle: leave the built-ins alone
  return [sys, ISRG_ROOT_X1];                       // the usual roots, plus ISRG for Let's Encrypt hosts
})();

// ---- Which way a request goes ----
// Even with those roots, Node 0.12 cannot verify Google's or Spotify's servers: it follows the chain
// the server sends to its very end instead of stopping at a root it already trusts, and those chains
// end in a cross-signature the TV doesn't have. The TV's own curl, with the same OpenSSL and the same
// roots, stops early and succeeds (measured on the 60UK6090PUA). So on Node 0.x, HTTPS goes through
// curl; plain http and every newer Node stay on Node's own client.
// TELEDASH_HTTPS_VIA_CURL overrides: "0" never, "1" all https, "all" http too (the tests use it).
var OLD_NODE = /^v0\./.test(process.version);
var CURL = ["/usr/bin/curl", "/bin/curl"].filter(function (p) { return fs.existsSync(p); })[0] || "curl";

function viaCurl(u) {
  var mode = process.env.TELEDASH_HTTPS_VIA_CURL;
  if (mode === "0") return false;
  if (mode === "all") return true;
  if (u.protocol !== "https:") return false;
  return mode === "1" || (OLD_NODE && !!CA);
}

function fail(message, code) {
  var e = util.httpError(502, message);
  if (code) e.code = code;
  return e;
}

function dropHeader(headers, name) {
  Object.keys(headers).forEach(function (k) { if (k.toLowerCase() === name) delete headers[k]; });
}

function isRedirect(status) { return [301, 302, 303, 307, 308].indexOf(status) >= 0; }

function tooBig(u, maxBytes) {
  return fail(u.hostname + " sent more data than expected (over " + Math.round(maxBytes / 1024) + " KB).");
}

// ---- Node's own client ----
// Resolves { status, headers, body }; a redirect resolves at once with an empty body.
function sendNode(u, method, body, h, left, maxBytes) {
  return new Promise(function (resolve, reject) {
    var reqOpts = {
      hostname: u.hostname.replace(/^\[|\]$/g, ""),
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: method,
      headers: h
    };
    if (CA && u.protocol === "https:") reqOpts.ca = CA;   // trust Let's Encrypt etc. on the old TV (see CA above)
    var req = (u.protocol === "https:" ? https : http).request(reqOpts, function (res) {
      var status = res.statusCode;
      if (isRedirect(status) && res.headers.location) {
        res.resume();
        clearTimeout(timer);
        return resolve({ status: status, headers: res.headers, body: Buffer.alloc(0) });
      }
      var chunks = [], size = 0;
      res.on("data", function (c) {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          clearTimeout(timer);
          reject(tooBig(u, maxBytes));
          return;
        }
        chunks.push(c);
      });
      res.on("end", function () {
        clearTimeout(timer);
        if (size <= maxBytes) resolve({ status: status, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on("error", function () { clearTimeout(timer); reject(fail("The connection to " + u.hostname + " broke off.")); });
    });
    var timer = setTimeout(function () {
      req.destroy();
      reject(fail(u.hostname + " took too long to answer.", "ETIMEDOUT"));
    }, left);
    req.on("error", function (e) {
      clearTimeout(timer);
      if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") reject(fail("Could not find " + u.hostname + ". Is the TV online?", e.code));
      else if (e.code === "ECONNREFUSED") reject(fail(u.hostname + " refused the connection.", e.code));
      else reject(fail("Could not reach " + u.hostname + ".", e.code));
    });
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

// ---- The TV's curl ----
// curl gets ONLY "-q -K -" on its command line; the address, headers and body (tokens, client
// secrets, auth codes, private calendar links) go in a config file on its stdin, so nothing secret
// is ever visible in the process list. curl does one hop: redirects come back to request() below.

// Roots for curl: the TV's bundle plus ISRG, written once into a private (0700) folder, so this also
// works on a TV whose system bundle was never patched. Off a TV, curl keeps its own roots.
var caFile = null;
function curlRoots() {
  if (!CA) return null;
  if (caFile && fs.existsSync(caFile)) return caFile;
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "teledash-ca-"));
  caFile = path.join(dir, "roots.pem");
  fs.writeFileSync(caFile, CA.join("\n"));
  return caFile;
}

// A quoted value in curl's config syntax: backslash escapes for \ " and the control characters.
function cfg(s) {
  return "\"" + String(s).replace(/\\/g, "\\\\").replace(/"/g, "\\\"")
    .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + "\"";
}

function curlConfig(u, method, body, h, left) {
  var lines = [
    "url = " + cfg(u.href),
    "silent",
    "include",                                     // status line and headers before the body
    "proto = \"=http,https\"",
    "max-time = " + (left / 1000 + 1).toFixed(3),  // a backstop: our own timer fires first
    "header = \"Expect:\""                         // no "100 Continue" round trip on bigger bodies
  ];
  if (method === "HEAD") lines.push("head");
  else lines.push("request = " + cfg(method));
  var roots = curlRoots();
  if (roots) lines.push("cacert = " + cfg(roots));
  Object.keys(h).forEach(function (k) {
    if (k.toLowerCase() === "content-length") return;   // curl counts the body itself
    lines.push("header = " + cfg((k + ": " + h[k]).replace(/[\r\n]/g, "")));   // no smuggled header lines
  });
  if (body !== null && body !== undefined) lines.push("data-raw = " + cfg(Buffer.isBuffer(body) ? body.toString("utf8") : body));
  return lines.join("\n") + "\n";
}

// curl's output with "include": one header block per response it read (a "100 Continue" block may
// come first), then the body. Returns { status, headers, body } or null when it can't be read.
function parseCurl(buf) {
  var s = buf.toString("binary"), pos = 0;        // binary: one character per byte, so offsets match buf
  for (;;) {
    var end = s.indexOf("\r\n\r\n", pos);
    if (end < 0) return null;
    var lines = s.slice(pos, end).split("\r\n");
    var m = /^HTTP\/[\d.]+ (\d{3})/.exec(lines[0]);
    if (!m) return null;
    var status = +m[1];
    if (status >= 100 && status < 200) { pos = end + 4; continue; }
    var headers = {};
    lines.slice(1).forEach(function (line) {
      var i = line.indexOf(":");
      if (i <= 0) return;
      var k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
      if (k === "set-cookie") (headers[k] = headers[k] || []).push(v);   // as Node gives it
      else headers[k] = k in headers ? headers[k] + ", " + v : v;
    });
    return { status: status, headers: headers, body: buf.slice(end + 4) };
  }
}

var CURL_EXIT = {
  6: function (u) { return fail("Could not find " + u.hostname + ". Is the TV online?", "ENOTFOUND"); },
  7: function (u) { return fail(u.hostname + " refused the connection.", "ECONNREFUSED"); },
  28: function (u) { return fail(u.hostname + " took too long to answer.", "ETIMEDOUT"); }
};

function sendCurl(u, method, body, h, left, maxBytes) {
  return new Promise(function (resolve, reject) {
    var done = false, chunks = [], size = 0;
    var limit = maxBytes + 64 * 1024;               // the body plus room for the headers
    function finish(err, r) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(r);
    }
    var p;
    try { p = child.spawn(CURL, ["-q", "-K", "-"], { stdio: ["pipe", "pipe", "ignore"] }); }
    catch (e) { return reject(fail("Could not reach " + u.hostname + ".", "ENOCURL")); }
    var timer = setTimeout(function () {
      p.kill("SIGKILL");
      finish(fail(u.hostname + " took too long to answer.", "ETIMEDOUT"));
    }, left);
    p.on("error", function () { finish(fail("Could not reach " + u.hostname + ".", "ENOCURL")); });
    p.stdout.on("data", function (c) {
      size += c.length;
      if (size > limit) { p.kill("SIGKILL"); return finish(tooBig(u, maxBytes)); }
      chunks.push(c);
    });
    p.on("close", function (code) {
      if (done) return;
      if (code !== 0) {
        var known = CURL_EXIT[code];
        return finish(known ? known(u) : fail("Could not reach " + u.hostname + ".", "CURL_" + code));
      }
      var r = parseCurl(Buffer.concat(chunks));
      if (!r) return finish(fail("The connection to " + u.hostname + " broke off."));
      if (r.body.length > maxBytes) return finish(tooBig(u, maxBytes));
      finish(null, r);
    });
    p.stdin.on("error", function () { /* curl exited early: its exit code says why */ });
    p.stdin.end(curlConfig(u, method, body, h, left));
  });
}

// opts: { url, method, headers, body (string|Buffer), timeout (ms), maxBytes, maxRedirects }
// Resolves { status, headers, body: Buffer } for any HTTP status; rejects on network trouble.
function request(opts) {
  var timeout = opts.timeout || 20000;
  var maxBytes = opts.maxBytes || 4 * 1024 * 1024;
  var maxRedirects = opts.maxRedirects === undefined ? 3 : opts.maxRedirects;
  var deadline = Date.now() + timeout;

  return new Promise(function (resolve, reject) {
    function go(url, method, body, headers, hops) {
      var u;
      try { u = new URL(url); } catch (e) { return reject(fail("That is not a valid web address.")); }
      if (u.protocol !== "https:" && u.protocol !== "http:") return reject(fail("Only http and https addresses are supported."));
      var h = Object.assign({ "User-Agent": "TeleDashPro", "Accept-Encoding": "identity" }, headers);
      if (body !== null && body !== undefined) h["Content-Length"] = Buffer.byteLength(body);
      var left = deadline - Date.now();
      if (left <= 0) return reject(fail(u.hostname + " took too long to answer.", "ETIMEDOUT"));

      (viaCurl(u) ? sendCurl : sendNode)(u, method, body, h, left, maxBytes).then(function (r) {
        var status = r.status;
        if (!isRedirect(status) || !r.headers.location) return resolve(r);
        if (hops >= maxRedirects) return reject(fail(u.hostname + " redirected too many times."));
        var next;
        try { next = new URL(r.headers.location, u); } catch (e) { return reject(fail(u.hostname + " sent a bad redirect.")); }
        if (u.protocol === "https:" && next.protocol !== "https:") return reject(fail(u.hostname + " tried to redirect to an insecure address."));
        var nh = Object.assign({}, headers);
        if (next.host !== u.host) dropHeader(nh, "authorization");   // never hand a token to another host
        var nm = method, nb = body;
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          nm = "GET"; nb = null; dropHeader(nh, "content-type");
        }
        go(next.href, nm, nb, nh, hops + 1);
      }, reject);
    }
    go(opts.url, opts.method || "GET", opts.body, opts.headers || {}, 0);
  });
}

// Fetches JSON; non-2xx answers reject with the status attached (e.status), the parsed body in e.data.
function json(opts) {
  return request(opts).then(function (r) {
    var data = null;
    try { data = JSON.parse(r.body.toString("utf8")); } catch (e) { data = null; }
    if (r.status < 200 || r.status > 299) {
      var e2 = fail(describeStatus(r.status, opts.url));
      e2.upstreamStatus = r.status;
      e2.data = data;
      throw e2;
    }
    if (data === null) throw fail("The answer from " + host(opts.url) + " was not valid JSON.");
    return data;
  });
}

function host(url) { try { return new URL(url).hostname; } catch (e) { return "the server"; } }

function describeStatus(status, url) {
  var h = host(url);
  if (status === 401 || status === 403) return h + " refused access (HTTP " + status + "). Check the token or sign in again.";
  if (status === 404) return h + " says the address was not found (HTTP 404).";
  if (status === 429) return h + " is asking us to slow down (HTTP 429). It will retry later.";
  if (status >= 500) return h + " is having trouble (HTTP " + status + "). It will retry later.";
  return h + " answered with an error (HTTP " + status + ").";
}

function form(obj) {
  return Object.keys(obj).map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(obj[k]); }).join("&");
}

module.exports = { request: request, json: json, form: form, describeStatus: describeStatus };
