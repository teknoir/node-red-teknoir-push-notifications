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

for (const [status, pattern] of [[400, /refused/], [413, /too long/]]) {
  test(`${status} is invalid and does not repeat what the server said`, async () => {
    await withServer((req, res) => reply(res, status, { error: { message: "ann@example.com is unknown" } }), async (server) => {
      const e = await failure(send(server));
      assert.equal(e.code, "invalid");
      assert.match(e.message, pattern);
      assert.doesNotMatch(e.message, /ann@/);
    });
  });
}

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

for (const [header, expected] of [["30", 30], [undefined, 60]]) {
  test(`429 with Retry-After ${header} asks to wait ${expected} s`, async () => {
    const headers = header === undefined ? {} : { "Retry-After": header };
    await withServer((req, res) => reply(res, 429, { error: "slow down" }, headers), async (server) => {
      const e = await failure(send(server));
      assert.equal(e.code, "rate_limited");
      assert.equal(e.retryAfterSeconds, expected);
    });
  });
}

test("Retry-After: anything but a positive whole number is a minute, and a day is the most", () => {
  for (const bad of ["0", "-5", "1.5", "soon", "", "Wed, 21 Oct 2026 07:28:00 GMT", null]) {
    assert.equal(parseRetryAfter(bad), 60, String(bad));
  }
  assert.equal(parseRetryAfter(" 7 "), 7);
  assert.equal(parseRetryAfter("9007199254740991"), 86400);
  assert.equal(parseRetryAfter("9".repeat(400)), 86400);
});

for (const status of [200, 204, 500]) {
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

for (const [name, finish] of [["breaks off", (res) => setTimeout(() => res.destroy(), 20)], ["stalls", () => {}]]) {
  test(`an answer that ${name} after the headers is unavailable`, async () => {
    await withServer((req, res) => {
      res.writeHead(202, { "Content-Length": "100" });
      res.write('{"recipients":');
      finish(res);
    }, async (server) => {
      const e = await failure(send(server, { timeoutMs: 200 }));
      assert.equal(e.code, "unavailable");
      assert.match(e.message, /did not finish/);
    });
  });
}
