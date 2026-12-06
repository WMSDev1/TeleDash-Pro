"use strict";
// lib/http over both transports: Node's own client, and the TV's curl (used on Node 0.x for HTTPS;
// forced here for plain http with TELEDASH_HTTPS_VIA_CURL=all so it runs against a local server).
var t = require("./harness");
var assert = require("assert");
var http = require("http");
var child = require("child_process");
var client = require("../lib/http");

var srv, base, other;           // other: the same server under a different host name
var seen = [];                  // what the server received, for checks

function start() {
  srv = http.createServer(function (req, res) {
    var chunks = [];
    req.on("data", function (c) { chunks.push(c); });
    req.on("end", function () {
      var body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: body });
      var p = req.url.split("?")[0];
      if (p === "/json") {
        res.setHeader("X-Test", "one two");
        res.setHeader("Set-Cookie", ["a=1", "b=2"]);
        res.setHeader("Content-Type", "application/json");
        return res.end(JSON.stringify({ ok: true, q: req.url.split("?")[1] || "" }));
      }
      if (p === "/echo") {
        res.setHeader("Content-Type", "application/json");
        return res.end(JSON.stringify({ method: req.method, type: req.headers["content-type"] || null, auth: req.headers.authorization || null, body: body }));
      }
      if (p === "/to-echo") { res.statusCode = 302; res.setHeader("Location", "/echo"); return res.end("moved"); }
      if (p === "/to-other") { res.statusCode = 307; res.setHeader("Location", other + "/echo"); return res.end(); }
      if (p === "/see-other") { res.statusCode = 303; res.setHeader("Location", "/echo"); return res.end(); }
      if (p === "/loop") { res.statusCode = 302; res.setHeader("Location", "/loop"); return res.end(); }
      if (p === "/big") { return res.end(Buffer.alloc(20000, 120)); }
      if (p === "/slow") { return; }                      // never answers
      if (p === "/status") { res.statusCode = 418; return res.end("{\"teapot\":true}"); }
      if (p === "/empty") { res.statusCode = 204; return res.end(); }
      res.statusCode = 404; res.end("{}");
    });
  });
  return new Promise(function (resolve) {
    srv.listen(0, "127.0.0.1", function () {
      base = "http://127.0.0.1:" + srv.address().port;
      other = "http://localhost:" + srv.address().port;
      resolve();
    });
  });
}

function mode(m) { process.env.TELEDASH_HTTPS_VIA_CURL = m; }

// Records every curl started, so the tests can check what reached its command line.
var spawned = [];
var realSpawn = child.spawn;
child.spawn = function (cmd, args) { spawned.push([cmd].concat(args || [])); return realSpawn.apply(child, arguments); };

t.test("start the local server", start);

// The same checks run over both transports, so the curl path must behave exactly like Node's.
["0", "all"].forEach(function (m) {
  var name = m === "0" ? "node" : "curl";

  t.test(name + ": status, headers and body", function () {
    mode(m);
    return client.request({ url: base + "/json?x=1" }).then(function (r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.headers["x-test"], "one two");
      assert.strictEqual(r.headers["content-type"], "application/json");
      assert.deepStrictEqual(r.headers["set-cookie"], ["a=1", "b=2"]);
      assert.deepStrictEqual(JSON.parse(r.body.toString()), { ok: true, q: "x=1" });
    });
  });

  t.test(name + ": a POST body arrives byte for byte, with its type and token", function () {
    mode(m);
    var body = "@starts-with-at \"quoted\" back\\slash\nnew line\ttab ünïcödé " + client.form({ code: "a/b+c=d&e" });
    return client.json({ url: base + "/echo", method: "POST", body: body,
      headers: { "Content-Type": "text/plain", Authorization: "Bearer tok" } }).then(function (d) {
      assert.strictEqual(d.method, "POST");
      assert.strictEqual(d.type, "text/plain");
      assert.strictEqual(d.auth, "Bearer tok");
      assert.strictEqual(d.body, body);
    });
  });

  t.test(name + ": a 302 after POST becomes a GET without the body; same host keeps the token", function () {
    mode(m);
    return client.json({ url: base + "/to-echo", method: "POST", body: "x=1",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Bearer tok" } }).then(function (d) {
      assert.strictEqual(d.method, "GET");
      assert.strictEqual(d.body, "");
      assert.strictEqual(d.type, null);
      assert.strictEqual(d.auth, "Bearer tok");
    });
  });

  t.test(name + ": a redirect to another host drops the token", function () {
    mode(m);
    return client.json({ url: base + "/to-other", headers: { Authorization: "Bearer tok" } }).then(function (d) {
      assert.strictEqual(d.auth, null);
    });
  });

  t.test(name + ": 303 turns into a GET", function () {
    mode(m);
    return client.json({ url: base + "/see-other", method: "POST", body: "x=1" }).then(function (d) {
      assert.strictEqual(d.method, "GET");
    });
  });

  t.test(name + ": too many redirects", function () {
    mode(m);
    return t.rejects(function () { return client.request({ url: base + "/loop" }); }, /redirected too many times/);
  });

  t.test(name + ": an answer over the size limit", function () {
    mode(m);
    return t.rejects(function () { return client.request({ url: base + "/big", maxBytes: 10000 }); }, /sent more data than expected/);
  });

  t.test(name + ": a server that never answers times out", function () {
    mode(m);
    return t.rejects(function () { return client.request({ url: base + "/slow", timeout: 800 }); }, /took too long to answer/);
  });

  t.test(name + ": an error status resolves for request() and rejects with the status for json()", function () {
    mode(m);
    return client.request({ url: base + "/status" }).then(function (r) {
      assert.strictEqual(r.status, 418);
      return client.json({ url: base + "/status" }).then(function () { throw new Error("should fail"); }, function (e) {
        assert.strictEqual(e.upstreamStatus, 418);
        assert.deepStrictEqual(e.data, { teapot: true });
      });
    });
  });

  t.test(name + ": an empty 204", function () {
    mode(m);
    return client.request({ url: base + "/empty" }).then(function (r) {
      assert.strictEqual(r.status, 204);
      assert.strictEqual(r.body.length, 0);
    });
  });

  t.test(name + ": a closed port is refused", function () {
    mode(m);
    return t.rejects(function () { return client.request({ url: "http://127.0.0.1:1/" }); }, /refused the connection/);
  });
});

t.test("curl: nothing secret reaches its command line", function () {
  mode("all");
  spawned.length = 0;
  return client.json({ url: base + "/echo?secret=link123", method: "POST", body: "client_secret=s3cr3t&code=c0de",
    headers: { Authorization: "Bearer t0ken" } }).then(function () {
    assert.ok(spawned.length >= 1, "curl was not used");
    spawned.forEach(function (argv) {
      assert.deepStrictEqual(argv.slice(1), ["-q", "-K", "-"]);
      assert.ok(!/link123|s3cr3t|c0de|t0ken/.test(argv.join(" ")));
    });
  });
});

t.test("curl: a header value cannot smuggle a second header", function () {
  mode("all");
  seen.length = 0;
  return client.request({ url: base + "/echo", headers: { "X-A": "one\r\nX-Injected: yes" } }).then(function () {
    var h = seen[seen.length - 1].headers;
    assert.strictEqual(h["x-injected"], undefined);
    assert.strictEqual(h["x-a"], "oneX-Injected: yes");
  });
});

t.test("plain http stays on Node unless forced", function () {
  delete process.env.TELEDASH_HTTPS_VIA_CURL;
  spawned.length = 0;
  return client.request({ url: base + "/json" }).then(function () {
    assert.strictEqual(spawned.length, 0);
  });
});

t.test("stop the local server", function () { srv.close(); });

t.run();
