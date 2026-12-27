"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { sendNotification, parseRetryAfter } = require("../src/client");
const { startServer, reply } = require("./support/http-server");

async function withServer(handler, fn) {
  const server = await startServer(handler);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

async function failure(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail("expected an error");
}

const send = (server, extra = {}) => sendNotification({ url: server.url, body: { title: "Hello" }, ...extra });

test("202 returns recipients and truncated, and posts JSON", async () => {
  await withServer((req, res) => reply(res, 202, { recipients: 3, truncated: true }), async (server) => {
    const result = await sendNotification({ url: server.url, body: { title: "Hi", to: ["a@b.co"] } });
    assert.deepEqual(result, { recipients: 3, truncated: true });
    const [r] = server.requests;
    assert.equal(r.method, "POST");
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(r.headers.authorization, undefined);
    assert.deepEqual(r.json, { title: "Hi", to: ["a@b.co"] });
  });
});

test("202 with zero recipients", async () => {
  await withServer((req, res) => reply(res, 202, { recipients: 0, truncated: false }), async (server) => {
    assert.deepEqual(await send(server), { recipients: 0, truncated: false });
  });
});

test("400 reads error.message", async () => {
  await withServer((req, res) => reply(res, 400, { error: { message: "title is too long" } }), async (server) => {
    const e = await failure(send(server));
    assert.equal(e.code, "invalid");
    assert.match(e.message, /title is too long/);
  });
});

test("400 reads error when it is a string", async () => {
  await withServer((req, res) => reply(res, 400, { error: "unknown field: x" }), async (server) => {
    const e = await failure(send(server));
    assert.equal(e.code, "invalid");
    assert.match(e.message, /unknown field: x/);
  });
});

test("400 without a readable body is still invalid", async () => {
  await withServer((req, res) => reply(res, 400, "nope"), async (server) => {
    const e = await failure(send(server));
    assert.equal(e.code, "invalid");
    assert.match(e.message, /refused/);
  });
});

test("403 is forbidden", async () => {
  await withServer((req, res) => reply(res, 403, { error: "no" }), async (server) => {
    assert.equal((await failure(send(server))).code, "forbidden");
  });
});

test("404 means notifications are off", async () => {
  await withServer((req, res) => reply(res, 404, {}), async (server) => {
    assert.equal((await failure(send(server))).code, "off");
  });
});

for (const [name, header, expected] of [
  ["a number of seconds", "30", 30],
  ["a number with spaces", " 7 ", 7],
  ["missing", undefined, 60],
  ["zero", "0", 60],
  ["negative", "-5", 60],
  ["a date", "Wed, 21 Oct 2026 07:28:00 GMT", 60],
  ["a decimal", "1.5", 60],
  ["text", "soon", 60],
  ["empty", "", 60],
  ["too large to count", "99999999999999999999", 60],
]) {
  test(`429 with Retry-After ${name}`, async () => {
    const headers = header === undefined ? {} : { "Retry-After": header };
    await withServer((req, res) => reply(res, 429, { error: "slow down" }, headers), async (server) => {
      const e = await failure(send(server));
      assert.equal(e.code, "rate_limited");
      assert.equal(e.retryAfterSeconds, expected);
      assert.ok(Number.isInteger(e.retryAfterSeconds) && e.retryAfterSeconds > 0);
    });
  });
}

test("parseRetryAfter handles non-strings", () => {
  assert.equal(parseRetryAfter(null), 60);
  assert.equal(parseRetryAfter(undefined), 60);
});

for (const status of [401, 500, 502, 503, 204, 200]) {
  test(`${status} is unavailable`, async () => {
    await withServer((req, res) => reply(res, status, status === 200 ? { recipients: 1, truncated: false } : {}), async (server) => {
      assert.equal((await failure(send(server))).code, "unavailable");
    });
  });
}

for (const [name, body] of [
  ["text", "accepted"],
  ["empty", ""],
  ["an empty object", "{}"],
  ["an array", "[]"],
  ["recipients as text", '{"recipients":"3","truncated":false}'],
  ["a negative count", '{"recipients":-1,"truncated":false}'],
  ["a missing truncated", '{"recipients":3}'],
]) {
  test(`202 with a body that is ${name} is unavailable`, async () => {
    await withServer((req, res) => reply(res, 202, body), async (server) => {
      assert.equal((await failure(send(server))).code, "unavailable");
    });
  });
}

test("a server that never answers times out", async () => {
  await withServer(() => {}, async (server) => {
    const started = Date.now();
    const e = await failure(send(server, { timeoutMs: 150 }));
    assert.equal(e.code, "unavailable");
    assert.match(e.message, /did not answer/);
    assert.ok(Date.now() - started < 3000);
  });
});

test("a redirect is not followed", async () => {
  const other = await startServer((req, res) => reply(res, 202, { recipients: 1, truncated: false }));
  try {
    await withServer((req, res) => {
      res.writeHead(302, { Location: other.url });
      res.end();
    }, async (server) => {
      assert.equal((await failure(send(server))).code, "unavailable");
      assert.equal(other.requests.length, 0);
    });
  } finally {
    await other.close();
  }
});

test("a refused connection is unavailable", async () => {
  const server = await startServer(() => {});
  await server.close();
  const e = await failure(send(server, { timeoutMs: 2000 }));
  assert.equal(e.code, "unavailable");
});

test("fetchImpl is used when given, and the request has a timeout signal and no redirects", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ recipients: 2, truncated: false }), { status: 202 });
  };
  const result = await sendNotification({ url: "http://127.0.0.1:1/x", body: { title: "T" }, fetchImpl });
  assert.deepEqual(result, { recipients: 2, truncated: false });
  assert.equal(seen.url, "http://127.0.0.1:1/x");
  assert.equal(seen.init.redirect, "error");
  assert.ok(seen.init.signal instanceof AbortSignal);
});
