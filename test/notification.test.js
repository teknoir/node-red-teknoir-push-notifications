"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const helper = require("node-red-node-test-helper");
const notificationNode = require("../src/notification");
const { startServer, reply, accepted } = require("./support/http-server");

helper.init(require.resolve("node-red"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SECRETS = ["SECRET-TITLE-xyz", "SECRET-MESSAGE-xyz", "secret.person@example.com"];

let server;
let node;
let sent;
let statuses;
let logs;

afterEach(async () => {
  await helper.unload();
  if (server) await server.close();
  server = undefined;
  delete process.env.TEKNOIR_NOTIFY_URL;
});

// Loads one notification node wired to a local server.
async function setup(config = {}, handler = accepted(3), id = "n1") {
  server = await startServer(handler);
  process.env.TEKNOIR_NOTIFY_URL = server.url;
  const flow = [
    { id: "f1", type: "tab" },
    {
      id,
      type: "teknoir-notification",
      z: "f1",
      title: "Hello",
      titleType: "str",
      message: "payload",
      messageType: "msg",
      to: "",
      link: "",
      interval: 60,
      replace: false,
      wires: [[]],
      ...config,
    },
  ];
  await helper.load(notificationNode, flow);
  node = helper.getNode(id);
  sent = [];
  statuses = [];
  logs = [];
  node.status = (s) => statuses.push(s);
  for (const level of ["log", "warn", "error", "debug", "trace"]) {
    node[level] = (...args) => logs.push(args);
  }
  return node;
}

// Delivers a message with the real (msg, send, done) signature and waits for done.
function deliver(msg) {
  return new Promise((resolve) => {
    node._inputCallback(
      msg,
      (m) => sent.push(m),
      (err) => resolve(err)
    );
  });
}

const lastStatus = () => statuses[statuses.length - 1];

// ---- 1, 8: evaluation and sending

test("sends title and payload text, then outputs msg.notification", async () => {
  await setup();
  const err = await deliver({ payload: "It is high" });
  assert.equal(err, undefined);
  assert.deepEqual(server.requests[0].json, { title: "Hello", message: "It is high" });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].notification, { recipients: 3, truncated: false });
  assert.equal(sent[0].payload, "It is high");
  assert.deepEqual(lastStatus(), { fill: "green", shape: "dot", text: "sent to 3 people" });
});

test("status for one person and for nobody", async () => {
  await setup({}, accepted(1));
  await deliver({ payload: "x" });
  assert.deepEqual(lastStatus(), { fill: "green", shape: "dot", text: "sent to 1 person" });
  await helper.unload();
  await server.close();
  await setup({}, accepted(0, true));
  await deliver({ payload: "x" });
  assert.deepEqual(lastStatus(), { fill: "grey", shape: "ring", text: "nobody has notifications on" });
  assert.deepEqual(sent[0].notification, { recipients: 0, truncated: true });
});

test("title and message can be jsonata expressions", async () => {
  await setup({ title: '"High: " & payload.name', titleType: "jsonata", message: "payload.text & '!'", messageType: "jsonata" });
  const err = await deliver({ payload: { name: "pump", text: "check it" } });
  assert.equal(err, undefined);
  assert.deepEqual(server.requests[0].json, { title: "High: pump", message: "check it!" });
});

test("title and message can come from msg properties", async () => {
  await setup({ title: "topic", titleType: "msg", message: "payload.text", messageType: "msg" });
  await deliver({ topic: "  From topic  ", payload: { text: "deep" } });
  assert.deepEqual(server.requests[0].json, { title: "From topic", message: "deep" });
});

test("a jsonata error is reported and nothing is sent", async () => {
  await setup({ title: "$notAFunction(", titleType: "jsonata" });
  const err = await deliver({ payload: 1 });
  assert.ok(err instanceof Error);
  assert.match(err.message, /title could not be read/);
  assert.equal(lastStatus().fill, "red");
  assert.equal(server.requests.length, 0);
});

// ---- 2: title

for (const [name, config, msg] of [
  ["empty", { title: "", titleType: "str" }, {}],
  ["blank", { title: "   ", titleType: "str" }, {}],
  ["undefined msg property", { title: "topic", titleType: "msg" }, {}],
  ["null msg property", { title: "topic", titleType: "msg" }, { topic: null }],
  ["jsonata to nothing", { title: "payload.nothing", titleType: "jsonata" }, { payload: {} }],
]) {
  test(`a title that is ${name} is an error and never calls the API`, async () => {
    await setup(config);
    const err = await deliver({ payload: "x", ...msg });
    assert.equal(err.message, "Set a title for the notification.");
    assert.deepEqual(lastStatus(), { fill: "red", shape: "ring", text: "no title" });
    assert.equal(server.requests.length, 0);
    assert.equal(sent.length, 0);
  });
}

// ---- 3: message

for (const [value, text] of [
  ["plain", "plain"],
  [42, "42"],
  [0, "0"],
  [true, "true"],
  [false, "false"],
]) {
  test(`message ${JSON.stringify(value)} becomes text`, async () => {
    await setup();
    assert.equal(await deliver({ payload: value }), undefined);
    assert.equal(server.requests[0].json.message, text);
  });
}

for (const [name, value] of [["an object", { a: 1 }], ["an array", [1, 2]], ["a Buffer", Buffer.from("hi")]]) {
  test(`message that is ${name} is an error`, async () => {
    await setup();
    const err = await deliver({ payload: value });
    assert.equal(err.message, "The message is not text. Choose a text property, for example msg.payload.text.");
    assert.deepEqual(lastStatus(), { fill: "red", shape: "ring", text: "not valid" });
    assert.equal(server.requests.length, 0);
  });
}

for (const [name, msg] of [["undefined", {}], ["null", { payload: null }], ["empty", { payload: "" }], ["blank", { payload: "  " }]]) {
  test(`message that is ${name} is sent without a message`, async () => {
    await setup();
    assert.equal(await deliver(msg), undefined);
    assert.deepEqual(server.requests[0].json, { title: "Hello" });
  });
}

test("a message field set to nothing sends without a message", async () => {
  await setup({ message: "", messageType: "msg" });
  assert.equal(await deliver({ payload: "ignored" }), undefined);
  assert.deepEqual(server.requests[0].json, { title: "Hello" });
});

// ---- 4: to

test("to: the field wins, is trimmed, lower-cased and de-duplicated", async () => {
  await setup({ to: " Ann@Example.com, bob@example.com ,,ann@example.com " });
  await deliver({ payload: "x", to: "other@example.com" });
  assert.deepEqual(server.requests[0].json.to, ["ann@example.com", "bob@example.com"]);
});

test("to: msg.to as a comma-separated string", async () => {
  await setup();
  await deliver({ payload: "x", to: "A@x.io, b@x.io" });
  assert.deepEqual(server.requests[0].json.to, ["a@x.io", "b@x.io"]);
});

test("to: msg.to as an array", async () => {
  await setup();
  await deliver({ payload: "x", to: ["A@x.io", " ", "a@x.io", "c@x.io"] });
  assert.deepEqual(server.requests[0].json.to, ["a@x.io", "c@x.io"]);
});

for (const to of [undefined, null, "", "  "]) {
  test(`to: ${JSON.stringify(to)} means everyone (no to in the body)`, async () => {
    await setup();
    await deliver({ payload: "x", to });
    assert.equal("to" in server.requests[0].json, false);
  });
}

test("to: exactly 20 addresses is fine, 21 is an error and no call", async () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `u${i}@x.io`);
  await setup({ interval: 0 });
  assert.equal(await deliver({ payload: "x", to: list(20) }), undefined);
  const err = await deliver({ payload: "x", to: list(21) });
  assert.match(err.message, /21 addresses/);
  assert.match(err.message, /At most 20/);
  assert.equal(server.requests.length, 1);
  assert.equal(lastStatus().text, "not valid");
});

test("to: duplicates do not count towards the 20", async () => {
  await setup();
  const to = Array.from({ length: 30 }, (_, i) => `u${i % 20}@x.io`);
  assert.equal(await deliver({ payload: "x", to }), undefined);
  assert.equal(server.requests[0].json.to.length, 20);
});

for (const to of ["not-an-email", "a@b", "a b@x.io", ["ok@x.io", "bad"], 42, { a: 1 }, ["ok@x.io", 5], ",", []]) {
  test(`to: ${JSON.stringify(to)} is an error and no call`, async () => {
    await setup();
    const err = await deliver({ payload: "x", to });
    assert.ok(err instanceof Error);
    assert.match(err.message, /msg\.to/);
    assert.equal(server.requests.length, 0);
    assert.equal(lastStatus().text, "not valid");
  });
}

test("to: a bad address in the field is an error that names the field", async () => {
  await setup({ to: "nobody" });
  const err = await deliver({ payload: "x" });
  assert.match(err.message, /The To field/);
  assert.equal(server.requests.length, 0);
});

// ---- 5: link

test("link: the field wins over msg.link", async () => {
  await setup({ link: " /robots " });
  await deliver({ payload: "x", link: "/other" });
  assert.equal(server.requests[0].json.link, "/robots");
});

test("link: msg.link is used when the field is empty", async () => {
  await setup();
  await deliver({ payload: "x", link: "/robots/a?b=1" });
  assert.equal(server.requests[0].json.link, "/robots/a?b=1");
});

test("link: a msg.link that is not a string is ignored", async () => {
  await setup();
  await deliver({ payload: "x", link: { a: 1 } });
  assert.equal("link" in server.requests[0].json, false);
});

for (const link of ["robots", "//evil.example", "https://evil.example", "/\\evil.example"]) {
  test(`link: ${JSON.stringify(link)} is an error and no call`, async () => {
    await setup();
    const err = await deliver({ payload: "x", link });
    assert.match(err.message, /single \//);
    assert.equal(server.requests.length, 0);
    assert.equal(lastStatus().text, "not valid");
  });
}

// ---- 6: replace

test("replace: the tag comes from the node id, cleaned, at most 40 characters", async () => {
  await setup({ replace: true }, accepted(1), "Ab.cd_12-x");
  await deliver({ payload: "x" });
  assert.equal(server.requests[0].json.tag, "node-bcd12-x");
});

test("replace: a long id is cut to 40 characters and the tag is stable", async () => {
  const id = "a1b2c3d4e5f6".repeat(6);
  await setup({ replace: true, interval: 0 }, accepted(1), id);
  await deliver({ payload: "x" });
  await deliver({ payload: "y" });
  const [a, b] = server.requests.map((r) => r.json.tag);
  assert.equal(a.length, 40);
  assert.equal(a, b);
  assert.match(a, /^[a-z0-9-]{1,40}$/);
  assert.ok(a.startsWith("node-a1b2c3d4"));
});

test("replace off: no tag", async () => {
  await setup({ replace: false });
  await deliver({ payload: "x" });
  assert.equal("tag" in server.requests[0].json, false);
});

// ---- 7: interval

test("interval: a second message inside the interval is dropped quietly", async () => {
  await setup({ interval: 60 });
  await deliver({ payload: "one" });
  const err = await deliver({ payload: "two" });
  assert.equal(err, undefined);
  assert.equal(server.requests.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(lastStatus().fill, "yellow");
  assert.match(lastStatus().text, /^held back until \d\d:\d\d:\d\d$/);
});

test("interval: sending works again when the interval has passed", async () => {
  await setup({ interval: 1 });
  await deliver({ payload: "one" });
  await sleep(1100);
  assert.equal(await deliver({ payload: "two" }), undefined);
  assert.equal(server.requests.length, 2);
});

test("interval: the held-back status is cleared when the hold is over", async () => {
  await setup({ interval: 1 });
  await deliver({ payload: "one" });
  await deliver({ payload: "two" });
  assert.equal(lastStatus().fill, "yellow");
  await sleep(1300);
  assert.deepEqual(lastStatus(), {});
});

test("interval: a failed call does not start the interval", async () => {
  let n = 0;
  await setup({ interval: 60 }, (req, res) => (n++ === 0 ? reply(res, 500, {}) : reply(res, 202, { recipients: 2, truncated: false })));
  const first = await deliver({ payload: "one" });
  assert.ok(first instanceof Error);
  assert.equal(await deliver({ payload: "two" }), undefined);
  assert.equal(server.requests.length, 2);
  assert.equal(sent.length, 1);
});

test("interval: a burst of 100 messages while a call is in flight sends one notification", async () => {
  await setup({ interval: 60 }, (req, res) => setTimeout(() => reply(res, 202, { recipients: 1, truncated: false }), 200));
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => deliver({ payload: `m${i}` })));
  assert.ok(results.every((r) => r === undefined));
  assert.equal(server.requests.length, 1);
  assert.equal(sent.length, 1);
});

test("interval: 0 turns the hold off", async () => {
  await setup({ interval: 0 });
  await deliver({ payload: "one" });
  await deliver({ payload: "two" });
  await Promise.all([deliver({ payload: "three" }), deliver({ payload: "four" })]);
  assert.equal(server.requests.length, 4);
  assert.equal(sent.length, 4);
});

for (const interval of ["", undefined, "abc", 1.5, -1, 100000]) {
  test(`interval: ${JSON.stringify(interval)} falls back to 60 seconds`, async () => {
    await setup({ interval });
    await deliver({ payload: "one" });
    await deliver({ payload: "two" });
    assert.equal(server.requests.length, 1);
  });
}

test("interval: a number kept as text works", async () => {
  await setup({ interval: "0" });
  await deliver({ payload: "one" });
  await deliver({ payload: "two" });
  assert.equal(server.requests.length, 2);
});

// ---- 9: 429

test("429: error, yellow status in minutes rounded up, and a hold until Retry-After has passed", async () => {
  let n = 0;
  await setup({ interval: 0 }, (req, res) =>
    n++ === 0 ? reply(res, 429, { error: "slow" }, { "Retry-After": "1" }) : reply(res, 202, { recipients: 1, truncated: false })
  );
  const err = await deliver({ payload: "one" });
  assert.equal(err.code, "rate_limited");
  assert.deepEqual(lastStatus(), { fill: "yellow", shape: "ring", text: "too many, try again in 1 min" });

  assert.equal(await deliver({ payload: "two" }), undefined);
  assert.equal(server.requests.length, 1);
  assert.match(lastStatus().text, /^held back until/);

  await sleep(1300);
  assert.deepEqual(lastStatus(), {});
  assert.equal(await deliver({ payload: "three" }), undefined);
  assert.equal(server.requests.length, 2);
  assert.equal(sent.length, 1);
});

test("429: 61 seconds shows 2 min, and the hold also applies with an interval", async () => {
  await setup({ interval: 5 }, (req, res) => reply(res, 429, {}, { "Retry-After": "61" }));
  await deliver({ payload: "one" });
  assert.equal(lastStatus().text, "too many, try again in 2 min");
  await deliver({ payload: "two" });
  assert.equal(server.requests.length, 1);
});

test("429: no Retry-After holds for a minute", async () => {
  await setup({ interval: 0 }, (req, res) => reply(res, 429, {}));
  await deliver({ payload: "one" });
  assert.equal(lastStatus().text, "too many, try again in 1 min");
  await deliver({ payload: "two" });
  assert.equal(server.requests.length, 1);
});

// ---- 10: other errors

for (const [status, body, code, text] of [
  [400, { error: { message: "bad" } }, "invalid", "not valid"],
  [403, {}, "forbidden", "not allowed here"],
  [404, {}, "off", "notifications are off"],
  [500, {}, "unavailable", "could not send"],
  [202, "garbage", "unavailable", "could not send"],
]) {
  test(`${status} gives done(error) and a red "${text}" status`, async () => {
    await setup({}, (req, res) => reply(res, status, body));
    const err = await deliver({ payload: "x" });
    assert.equal(err.code, code);
    assert.deepEqual(lastStatus(), { fill: "red", shape: "ring", text });
    assert.equal(sent.length, 0);
  });
}

test("a network error gives done(error) and could not send", async () => {
  await setup();
  await server.close();
  const err = await deliver({ payload: "x" });
  assert.equal(err.code, "unavailable");
  assert.equal(lastStatus().text, "could not send");
});

test("the default URL is used when TEKNOIR_NOTIFY_URL is not set", async () => {
  await setup();
  delete process.env.TEKNOIR_NOTIFY_URL;
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ recipients: 1, truncated: false }), { status: 202 });
  };
  try {
    await deliver({ payload: "x" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(urls, ["http://backstage-api.teknoir-system.svc.cluster.local/api/device/notify"]);
});

// ---- 11: close

test("close: an answer that arrives after close does nothing", async () => {
  await setup({ interval: 60 }, (req, res) => setTimeout(() => reply(res, 202, { recipients: 2, truncated: false }), 300));
  const pending = deliver({ payload: "x" });
  await sleep(50);
  await helper.unload();
  assert.equal(await pending, undefined);
  await sleep(100);
  assert.equal(sent.length, 0);
  assert.deepEqual(statuses, []);
});

test("close: a failed answer after close does not report an error", async () => {
  await setup({}, (req, res) => setTimeout(() => reply(res, 500, {}), 200));
  const pending = deliver({ payload: "x" });
  await sleep(50);
  await helper.unload();
  assert.equal(await pending, undefined);
  assert.deepEqual(statuses, []);
});

test("close: the timer that clears the hold status is stopped", async () => {
  await setup({ interval: 1 });
  await deliver({ payload: "one" });
  await deliver({ payload: "two" });
  const before = statuses.length;
  await helper.unload();
  await sleep(1300);
  assert.equal(statuses.length, before);
});

// ---- 12: logging

test("nothing logs the title, the message or an address", async () => {
  const [title, message, email] = SECRETS;
  const seen = [];
  const collect = (errors) =>
    seen.push(JSON.stringify([logs, helper._logSpy ? helper._logSpy.args : [], errors.map((e) => e && e.message), statuses]));

  await setup({ title, interval: 0, to: email }, (req, res) => reply(res, 500, { error: `${title} ${message} ${email}` }));
  collect([
    await deliver({ payload: message }),
    await deliver({ payload: { message } }),
    await deliver({ payload: message, link: "nope" }),
  ]);
  await helper.unload();
  await server.close();

  await setup({ title, interval: 0 }, (req, res) => reply(res, 400, { error: { message: "bad" } }));
  collect([
    await deliver({ payload: message, to: [email, "not-an-email"] }),
    await deliver({ payload: message, to: email }),
    await deliver({ payload: message, to: Array.from({ length: 25 }, (_, i) => `${i}${email}`) }),
  ]);

  const everything = seen.join("\n");
  for (const secret of SECRETS) assert.equal(everything.includes(secret), false, `leaked ${secret}`);
});
