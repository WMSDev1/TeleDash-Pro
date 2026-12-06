"use strict";
// Make the helper run on very old Node. The 2021 OLED (webOS 6) has Node 8; the 2018 TV
// (60UK6090PUA, webOS 4) has Node 0.12.2, which is missing a handful of the built-ins this
// code calls. Requiring this module installs just those, and only when they are absent, so on
// Node 8+ (that TV, CI, a dev Mac) every check below is already true and nothing changes.
//
// Written in Node-0.12 syntax on purpose (var/function only, no octal literals under "use
// strict"): it has to parse and run on 0.12 to patch anything. See CONTRACT.md and ADR-34.
//
// Installs, each only if missing: Object.assign, Buffer.from, Buffer.alloc,
// Buffer.prototype.indexOf, fs.mkdtempSync, crypto.timingSafeEqual, and a small stand-in for
// the WHATWG URL built on the legacy url.parse/url.resolve that 0.12 does have. The URL
// stand-in covers only the members the helper reads (protocol, host, hostname, port, pathname,
// search, hash, origin, href, searchParams.get/has) — it is not a complete WHATWG URL, and it
// inherits legacy url.parse's quirks, so it is for this project's own trusted inputs, not a
// general parser. The real proof is the helper running on the TV; see ADR-34.

var crypto = require("crypto");
var nodeUrl = require("url");
var querystring = require("querystring");
var fs = require("fs");

// ---- Object.assign(target, ...sources) ----
function objectAssign(target) {
  if (target == null) throw new TypeError("Cannot convert undefined or null to object");
  var to = Object(target);
  for (var i = 1; i < arguments.length; i++) {
    var src = arguments[i];
    if (src == null) continue;
    for (var key in src) {
      if (Object.prototype.hasOwnProperty.call(src, key)) to[key] = src[key];
    }
  }
  return to;
}

// ---- Buffer.from / Buffer.alloc (0.12 only has the `new Buffer` constructor) ----
function bufferFrom(value, a, b) { return new Buffer(value, a, b); }
function bufferAlloc(size, fill, encoding) {
  var buf = new Buffer(size);
  buf.fill(fill === undefined ? 0 : fill, encoding);
  return buf;
}

// ---- Buffer.prototype.indexOf(value[, byteOffset][, encoding]) ----
// Enough of the real method for our use (a short string or byte searched from an offset).
function bufferIndexOf(value, byteOffset, encoding) {
  var hay = this;
  if (typeof byteOffset === "string") { encoding = byteOffset; byteOffset = 0; }
  var start = byteOffset | 0;
  if (start < 0) start = Math.max(hay.length + start, 0);
  var needle;
  if (typeof value === "number") needle = new Buffer([value & 0xff]);
  else if (Buffer.isBuffer(value)) needle = value;
  else needle = new Buffer(String(value), encoding || "utf8");
  if (needle.length === 0) return start <= hay.length ? start : hay.length;
  for (var i = start; i + needle.length <= hay.length; i++) {
    var hit = true;
    for (var j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { hit = false; break; }
    }
    if (hit) return i;
  }
  return -1;
}

// ---- fs.mkdtempSync(prefix): make a uniquely named directory, private to the owner ----
function mkdtempSync(prefix) {
  for (var tries = 0; ; tries++) {
    var dir = prefix + crypto.randomBytes(6).toString("hex");
    try { fs.mkdirSync(dir, parseInt("700", 8)); return dir; }   // 0700, written octal-literal-free for strict mode
    catch (e) { if (e.code !== "EEXIST" || tries > 20) throw e; }
  }
}

// ---- crypto.timingSafeEqual(a, b) ----
function timingSafeEqual(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) throw new TypeError("Both arguments must be Buffers");
  if (a.length !== b.length) throw new RangeError("Input buffers must have the same byte length");
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---- a minimal WHATWG-style URL over the legacy url.parse/url.resolve ----
function SearchParams(owner) { this._owner = owner; }
SearchParams.prototype._parsed = function () {
  return querystring.parse((this._owner.search || "").replace(/^\?/, ""));
};
SearchParams.prototype.get = function (name) {
  var v = this._parsed()[name];
  if (v === undefined) return null;
  return Array.isArray(v) ? v[0] : v;
};
SearchParams.prototype.has = function (name) { return this._parsed()[name] !== undefined; };
SearchParams.prototype.toString = function () { return (this._owner.search || "").replace(/^\?/, ""); };

function PolyfillURL(input, base) {
  var full = base ? nodeUrl.resolve(String(base), String(input)) : String(input);
  var p = nodeUrl.parse(full);
  // A WHATWG URL requires a scheme and (for non-file schemes) a host; reject anything else, the
  // way `new URL()` does, so callers' try/catch validation keeps working.
  if (!p.protocol || (!p.host && p.protocol !== "file:")) throw new TypeError("Invalid URL: " + input);
  this.protocol = p.protocol;              // "https:"
  this.hostname = p.hostname || "";        // no port
  this.port = p.port || "";
  this.host = p.host || "";                // hostname[:port]
  this.pathname = p.pathname || "/";
  this.search = p.search || "";            // includes the leading "?"
  this.hash = p.hash || "";                // includes the leading "#"
  this.username = "";
  this.password = "";
  this.searchParams = new SearchParams(this);
}
PolyfillURL.prototype.toString = function () { return this.href; };
Object.defineProperty(PolyfillURL.prototype, "origin", {
  get: function () { return this.protocol + "//" + this.host; }
});
Object.defineProperty(PolyfillURL.prototype, "href", {
  get: function () { return this.protocol + "//" + this.host + this.pathname + this.search + this.hash; }
});

// Install the missing pieces, leaving a modern runtime untouched.
if (typeof Object.assign !== "function") Object.assign = objectAssign;
if (typeof Buffer.from !== "function" || Buffer.from === Uint8Array.from) Buffer.from = bufferFrom;
if (typeof Buffer.alloc !== "function") Buffer.alloc = bufferAlloc;
if (typeof Buffer.prototype.indexOf !== "function") Buffer.prototype.indexOf = bufferIndexOf;
if (typeof fs.mkdtempSync !== "function") fs.mkdtempSync = mkdtempSync;
if (typeof crypto.timingSafeEqual !== "function") crypto.timingSafeEqual = timingSafeEqual;
if (typeof nodeUrl.URL !== "function") nodeUrl.URL = PolyfillURL;

// Exported so the tests can exercise these directly on a modern Node, where the natives above
// are never swapped in.
module.exports = {
  objectAssign: objectAssign,
  bufferFrom: bufferFrom,
  bufferAlloc: bufferAlloc,
  bufferIndexOf: bufferIndexOf,
  mkdtempSync: mkdtempSync,
  timingSafeEqual: timingSafeEqual,
  URL: PolyfillURL
};
