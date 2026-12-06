"use strict";
// The Node-0.12 fallbacks in lib/compat.js. On CI's modern Node the natives are never swapped
// in, so the tests call the exported stand-ins directly to prove they behave. (ADR-34)
var t = require("./harness");
var assert = require("assert");
var compat = require("../lib/compat");

t.test("objectAssign copies own enumerable keys, later sources win, null sources skipped", function () {
  var out = compat.objectAssign({ a: 1, b: 1 }, null, { b: 2, c: 3 }, undefined, { c: 4 });
  assert.deepStrictEqual(out, { a: 1, b: 2, c: 4 });
  var target = {};
  assert.strictEqual(compat.objectAssign(target, { x: 1 }), target);   // returns the target itself
});

t.test("bufferFrom / bufferAlloc build the expected bytes", function () {
  assert.strictEqual(compat.bufferFrom("AB").toString("hex"), "4142");
  assert.strictEqual(compat.bufferFrom([1, 2, 3])[1], 2);
  assert.strictEqual(compat.bufferFrom("4142", "hex").toString("utf8"), "AB");
  var z = compat.bufferAlloc(3);
  assert.strictEqual(z.length, 3);
  assert.strictEqual(z[0] + z[1] + z[2], 0);                           // zero-filled by default
  assert.strictEqual(compat.bufferAlloc(2, 0x61).toString("utf8"), "aa");
});

t.test("bufferIndexOf finds a string, respects the offset, and reports misses", function () {
  var buf = compat.bufferFrom("HTTP/1.1 101\r\n\r\nbody");
  assert.strictEqual(compat.bufferIndexOf.call(buf, "\r\n\r\n"), 12);
  assert.strictEqual(compat.bufferIndexOf.call(buf, "\r\n"), 12);
  assert.strictEqual(compat.bufferIndexOf.call(buf, "\r\n", 13), 14);  // first CRLF after the start offset
  assert.strictEqual(compat.bufferIndexOf.call(buf, "nope"), -1);
  assert.strictEqual(compat.bufferIndexOf.call(buf, 0x48), 0);         // a single byte: 'H'
});

t.test("timingSafeEqual: true for equal, false for unequal, throws on length mismatch", function () {
  var a = compat.bufferFrom("secret"), b = compat.bufferFrom("secret"), c = compat.bufferFrom("secreT");
  assert.strictEqual(compat.timingSafeEqual(a, b), true);
  assert.strictEqual(compat.timingSafeEqual(a, c), false);
  assert.throws(function () { compat.timingSafeEqual(a, compat.bufferFrom("short")); }, /same byte length/);
});

t.test("URL stand-in parses, resolves against a base, and reads query parameters", function () {
  var u = new compat.URL("https://host.example:8443/a/b?code=xyz&state=1#frag");
  assert.strictEqual(u.protocol, "https:");
  assert.strictEqual(u.hostname, "host.example");
  assert.strictEqual(u.port, "8443");
  assert.strictEqual(u.host, "host.example:8443");
  assert.strictEqual(u.pathname, "/a/b");
  assert.strictEqual(u.origin, "https://host.example:8443");
  assert.strictEqual(u.searchParams.get("code"), "xyz");
  assert.strictEqual(u.searchParams.has("state"), true);
  assert.strictEqual(u.searchParams.get("missing"), null);
  // request-target form used by the server: a path resolved against a dummy base
  var r = new compat.URL("/api/local/apps?x=1", "http://localhost");
  assert.strictEqual(r.pathname, "/api/local/apps");
  assert.strictEqual(r.searchParams.get("x"), "1");
  // a relative redirect resolved against an absolute base keeps the base's host
  var next = new compat.URL("/login", "https://auth.example/start");
  assert.strictEqual(next.hostname, "auth.example");
  assert.strictEqual(next.href, "https://auth.example/login");
});

t.test("URL stand-in rejects a non-URL the way new URL() does", function () {
  assert.throws(function () { return new compat.URL("not a url"); }, TypeError);
  assert.throws(function () { return new compat.URL("/bare/path"); }, TypeError);   // no scheme, no base
});

t.run();
