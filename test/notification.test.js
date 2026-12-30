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
let calls;

afterEach(async () => {
  for (const call of calls) assert.ok(call.done <= 1 && call.send <= 1, "send and done run at most once per message");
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
      toType: "all",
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
  calls = [];
  node.status = (s) => statuses.push(s);
  for (const level of ["log", "warn", "error", "debug", "trace"]) {
    node[level] = (...args) => logs.push(args);
  }
  return node;
}

// Delivers a message with the real (msg, send, done) signature and waits for done.
function deliver(msg) {
  return new Promise((resolve) => {
    const call = { send: 0, done: 0 };
    calls.push(call);
    node._inputCallback(
      msg,
      (m) => {
        call.send += 1;
        sent.push(m);
      },
      (err) => {
        call.done += 1;
        resolve(err);
      }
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

for (const [recipients, truncated, status] of [
  [1, false, { fill: "green", shape: "dot", text: "sent to 1 person" }],
  [0, true, { fill: "grey", shape: "ring", text: "nobody has notifications on" }],
]) {
  test(`${recipients} recipients: "${status.text}"`, async () => {
    await setup({}, accepted(recipients, truncated));
    await deliver({ payload: "x" });
    assert.deepEqual(lastStatus(), status);
    assert.deepEqual(sent[0].notification, { recipients, truncated });
  });
}

test("long text is cut to one character over the limit, so Teknoir shortens it and says so", async () => {
  await setup({ title: "topic", titleType: "msg" });
  await deliver({ topic: "\u{1F916}".repeat(500), payload: "x".repeat(1e6) });
  const { title, message } = server.requests[0].json;
  assert.equal(title, "\u{1F916}".repeat(81));
  assert.equal(message, "x".repeat(201));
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

test("a node whose title or message is missing from the flow never sends the word undefined", async () => {
  await setup({ title: undefined });
  assert.equal((await deliver({ payload: "x" })).message, "Set a title for the notification.");
  await helper.unload();
  await server.close();
  await setup({ message: undefined, messageType: "str" });
  assert.equal(await deliver({ payload: "x" }), undefined);
  assert.deepEqual(server.requests[0].json, { title: "Hello" });
});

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

test("to: everyone sends no to, whatever msg.to says", async () => {
  await setup({ interval: 0 });
  await deliver({ payload: "x" });
  await deliver({ payload: "x", to: "ann@example.com" });
  assert.deepEqual(server.requests.map((q) => "to" in q.json), [false, false]);
});

test("to: addresses are trimmed, lower-cased and de-duplicated, and msg.to is ignored", async () => {
  await setup({ toType: "str", to: " Ann@Example.com, bob@example.com ,,ann@example.com " });
  await deliver({ payload: "x", to: "other@example.com" });
  assert.deepEqual(server.requests[0].json.to, ["ann@example.com", "bob@example.com"]);
});

for (const [name, to] of [["a string with commas", "A@x.io, b@x.io, a@x.io"], ["an array", ["A@x.io", " ", "a@x.io", "b@x.io"]]]) {
  test(`to: a message property that is ${name}`, async () => {
    await setup({ toType: "msg", to: "who.list" });
    await deliver({ payload: "x", who: { list: to } });
    assert.deepEqual(server.requests[0].json.to, ["a@x.io", "b@x.io"]);
  });
}

for (const [name, msg] of [
  ["missing", {}],
  ...[undefined, null, "", "  ", ",", [], [" "]].map((to) => [JSON.stringify(to) ?? "undefined", { to }]),
]) {
  test(`to: msg.to that is ${name} never means everyone`, async () => {
    await setup({ toType: "msg", to: "to" });
    const err = await deliver({ payload: "x", ...msg });
    assert.equal(err.message, "msg.to has no email address.");
    assert.equal(server.requests.length, 0);
    assert.equal(lastStatus().text, "not valid");
  });
}

for (const [config, pattern] of [
  [{ toType: "str", to: "" }, /The To field has no email address/],
  [{ toType: "str", to: "nobody" }, /The To field has an entry/],
  [{ toType: undefined }, /Choose who gets/],
]) {
  test(`to: ${JSON.stringify(config)} is an error and no call`, async () => {
    await setup(config);
    assert.match((await deliver({ payload: "x" })).message, pattern);
    assert.equal(server.requests.length, 0);
  });
}

for (const to of ["not-an-email", "a@b", "a b@x.io", ["ok@x.io", "bad"], 42, { a: 1 }, ["ok@x.io", 5]]) {
  test(`to: ${JSON.stringify(to)} is an error and no call`, async () => {
    await setup({ toType: "msg", to: "to" });
    assert.match((await deliver({ payload: "x", to })).message, /^msg\.to /);
    assert.equal(server.requests.length, 0);
  });
}

test("to: at most 20 different addresses", async () => {
  const list = (n) => Array.from({ length: n }, (_, i) => `u${i % 21}@x.io`);
  await setup({ toType: "msg", to: "to", interval: 0 });
  assert.match((await deliver({ payload: "x", to: list(21) })).message, /21 addresses. At most 20/);
  assert.equal(await deliver({ payload: "x", to: [...list(20), ...list(20)] }), undefined);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].json.to.length, 20);
});

test("to: a huge address is refused at once", async () => {
  await setup({ toType: "msg", to: "to" });
  const started = Date.now();
  assert.ok((await deliver({ payload: "x", to: `a@${".".repeat(200000)}@` })) instanceof Error);
  assert.ok(Date.now() - started < 500);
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

test("link: spaces and accents are sent the way a browser writes them", async () => {
  await setup();
  await deliver({ payload: "x", link: "/robots/lab 1?q=caf\xe9#a b" });
  assert.equal(server.requests[0].json.link, "/robots/lab%201?q=caf%C3%A9#a%20b");
});

test("link: a msg.link that is not a string is ignored", async () => {
  await setup();
  await deliver({ payload: "x", link: { a: 1 } });
  assert.equal("link" in server.requests[0].json, false);
});

const badLinks = ["robots", "//evil.example", "https://evil.example", "/\\evil.example", "/api/x", "/OAuth2?x", `/${"x".repeat(200)}`];
// Refused by Teknoir although they look fine as written.
badLinks.push("/x/../api/y", "/%61pi/x", "/%2561pi/x", "/x/..//y", "/robots/100%", "/robots/100%25", "/ro\tbots", "/robots/1\n/robots/2", "/\t/evil.example/x", `/${"\xe9".repeat(40)}`);
for (const link of badLinks) {
  test(`link: ${JSON.stringify(link)} is an error and no call`, async () => {
    await setup();
    const err = await deliver({ payload: "x", link });
    assert.match(err.message, /^The link /);
    assert.equal(server.requests.length, 0);
    assert.equal(lastStatus().text, "not valid");
  });
}

// ---- 6: replace

test("replace: the tag is the same every time, and its own for nodes deep inside subflows", async () => {
  const parent = `${"a1b2c3d4e5f60718"}-${"0918273645546372"}`;
  const tags = [];
  for (const id of [`${parent}-1111111111111111`, `${parent}-1111111111111112`]) {
    await setup({ replace: true, interval: 0 }, accepted(1), id);
    await deliver({ payload: "x" });
    await deliver({ payload: "y" });
    const [a, b] = server.requests.map((q) => q.json.tag);
    assert.match(a, /^node-[0-9a-f]{32}$/);
    assert.equal(a, b);
    tags.push(a);
    await helper.unload();
    await server.close();
  }
  assert.notEqual(tags[0], tags[1]);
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
  assert.match(lastStatus().text, /^held back until \d\d:\d\d:\d\d UTC$/);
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

test("a bad message does not cost the next one its notification", async () => {
  await setup({ interval: 60 });
  const [bad, good] = await Promise.all([deliver({ payload: { a: 1 } }), deliver({ payload: "hot" })]);
  assert.ok(bad instanceof Error);
  assert.equal(good, undefined);
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].json.message, "hot");
});

for (const interval of [0, 60]) {
  test(`after a failed send the node waits 10 seconds and keeps the reason (interval ${interval})`, async (t) => {
    let n = 0;
    await setup({ interval }, (req, res) => (n++ === 0 ? reply(res, 404, {}) : reply(res, 202, { recipients: 2, truncated: false })));
    assert.equal((await deliver({ payload: "one" })).code, "off");
    for (let k = 0; k < 20; k++) assert.equal(await deliver({ payload: `m${k}` }), undefined);
    assert.equal(server.requests.length, 1);
    assert.equal(lastStatus().text, "notifications are off");

    const later = Date.now() + 10001;
    t.mock.method(Date, "now", () => later);
    assert.equal(await deliver({ payload: "two" }), undefined);
    assert.equal(server.requests.length, 2);
    assert.equal(lastStatus().text, "sent to 2 people");
  });
}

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

for (const interval of [undefined, 100000]) {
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

for (const interval of [0, 5]) {
  test(`429: the reason stays until Retry-After has passed, then sending works (interval ${interval})`, async (t) => {
    let n = 0;
    await setup({ interval }, (req, res) =>
      n++ === 0 ? reply(res, 429, { error: "slow" }, { "Retry-After": "90" }) : reply(res, 202, { recipients: 1, truncated: false })
    );
    const start = Date.UTC(2026, 0, 1, 12, 0, 0);
    let now = start;
    t.mock.method(Date, "now", () => now);

    const err = await deliver({ payload: "one" });
    assert.equal(err.code, "rate_limited");
    const reason = { fill: "yellow", shape: "ring", text: "too many, held back until 12:01:30 UTC" };
    assert.deepEqual(lastStatus(), reason);

    now = start + 89999;
    assert.equal(await deliver({ payload: "two" }), undefined);
    assert.equal(server.requests.length, 1);
    assert.deepEqual(lastStatus(), reason);

    now = start + 90000;
    assert.equal(await deliver({ payload: "three" }), undefined);
    assert.equal(server.requests.length, 2);
    assert.equal(sent.length, 1);
  });
}

// With interval 0 several calls run at once, and their answers can disagree.
for (const [name, first, second, held, text] of [
  ["a success after a failure ends the pause", [500], [202, { recipients: 1, truncated: false }], false, "sent to 1 person"],
  ["a failure after a 429 keeps the 429's reason", [429, {}, { "Retry-After": "300" }], [500], true, /^too many, held back until/],
  ["a success after a 429 does not end the wait", [429, {}, { "Retry-After": "300" }], [202, { recipients: 1, truncated: false }], true, /^too many, held back until/],
]) {
  test(`two calls at once: ${name}`, async () => {
    let n = 0;
    await setup({ interval: 0 }, (req, res) => {
      const [status, body = {}, headers] = [first, second][n] || [202, { recipients: 1, truncated: false }];
      setTimeout(() => reply(res, status, body, headers), 60 * ++n);
    });
    await Promise.all([deliver({ payload: "a" }), deliver({ payload: "b" })]);
    assert.match(lastStatus().text, new RegExp(text));
    await deliver({ payload: "c" });
    assert.equal(server.requests.length, held ? 2 : 3);
  });
}

// ---- 10: other errors

for (const [status, body, code, text] of [
  [400, { error: { message: "bad" } }, "invalid", "not valid"],
  [403, {}, "forbidden", "not allowed here"],
  [404, {}, "off", "notifications are off"],
  [500, {}, "unavailable", "could not send"],
]) {
  test(`${status} gives done(error) and a red "${text}" status`, async () => {
    await setup({}, (req, res) => reply(res, status, body));
    const err = await deliver({ payload: "x" });
    assert.equal(err.code, code);
    assert.deepEqual(lastStatus(), { fill: "red", shape: "ring", text });
    assert.equal(sent.length, 0);
  });
}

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

for (const [name, status, body] of [["an answer", 202, { recipients: 2, truncated: false }], ["an error", 500, {}]]) {
  test(`close: ${name} that arrives after close does nothing`, async () => {
    await setup({}, (req, res) => setTimeout(() => reply(res, status, body), 200));
    deliver({ payload: "x" });
    await sleep(50);
    await helper.unload();
    await sleep(300);
    assert.deepEqual(calls, [{ send: 0, done: 0 }]);
    assert.deepEqual(statuses, [{}]);
  });
}

// ---- 12: logging

// A real flow: Node-RED's own done(), error log and Catch node.
async function runFlow({ config, handler, msg, withCatch }) {
  server = await startServer(handler);
  process.env.TEKNOIR_NOTIFY_URL = server.url;
  calls = [];
  const flow = [
    { id: "f1", type: "tab" },
    { id: "n1", type: "teknoir-notification", z: "f1", titleType: "str", message: "payload", messageType: "msg", to: "to", toType: "msg", interval: 0, wires: [["out"]], ...config },
    { id: "out", type: "helper", z: "f1" },
    { id: "caught", type: "helper", z: "f1" },
  ];
  if (withCatch) flow.push({ id: "c1", type: "catch", z: "f1", scope: ["n1"], wires: [["caught"]] });
  await helper.load([notificationNode, require("@node-red/nodes/core/common/25-catch.js")], flow);
  const seen = { out: [], caught: [] };
  for (const id of ["out", "caught"]) helper.getNode(id).on("input", (m) => seen[id].push(m));
  helper.getNode("n1").receive(msg);
  await sleep(200);
  // JSON leaves out an Error's text, which is the very thing that gets logged.
  const withErrors = (key, v) => (v instanceof Error ? { ...v, message: v.message, stack: v.stack } : v);
  return { ...seen, log: JSON.stringify(helper.log().args, withErrors) };
}

test("a Catch node gets a failed message once, with the reason and the message itself", async () => {
  const { out, caught } = await runFlow({
    config: { title: "Hello", toType: "all" },
    handler: (req, res) => reply(res, 500, {}),
    msg: { payload: "hot", mine: 1 },
    withCatch: true,
  });
  assert.equal(out.length, 0);
  assert.equal(caught.length, 1);
  assert.match(caught[0].error.message, /could not send/);
  assert.equal(caught[0].payload, "hot");
  assert.equal(caught[0].mine, 1);
});

test("a Change node whose lookup finds nobody deletes msg.to, and nobody is notified", async () => {
  server = await startServer(accepted(9));
  process.env.TEKNOIR_NOTIFY_URL = server.url;
  calls = [];
  await helper.load([notificationNode, require("@node-red/nodes/core/function/15-change.js")], [
    { id: "f1", type: "tab" },
    { id: "ch", type: "change", z: "f1", rules: [{ t: "set", p: "to", pt: "msg", to: "payload.emails", tot: "jsonata" }], wires: [["n1"]] },
    { id: "n1", type: "teknoir-notification", z: "f1", title: "Hello", titleType: "str", message: "", messageType: "msg", to: "to", toType: "msg", interval: 0, wires: [[]] },
  ]);
  const errors = [];
  helper.getNode("n1").error = (e) => errors.push(e.message);
  helper.getNode("ch").receive({ payload: {}, to: "old@example.com" });
  await sleep(200);
  assert.deepEqual(errors, ["msg.to has no email address."]);
  assert.equal(server.requests.length, 0);
});

const [TITLE, MESSAGE, EMAIL] = SECRETS;
const echo = (status) => (req, res) => reply(res, status, { error: { message: `${TITLE} ${MESSAGE} ${EMAIL}` } });
for (const [name, config, handler, extra] of [
  ["an expression that fails on it", { message: "$number(payload)", messageType: "jsonata" }, accepted(1)],
  ["a 400 that repeats it", {}, echo(400)],
  ["a 500 that repeats it", {}, echo(500)],
  ["a bad link", { link: "nope" }, accepted(1)],
  ["a bad address list", {}, accepted(1), { to: [EMAIL, "not-an-email"] }],
]) {
  test(`the log never has the title, the message or an address: ${name}`, async () => {
    const { log } = await runFlow({ config: { title: TITLE, ...config }, handler, msg: { payload: MESSAGE, to: EMAIL, ...extra } });
    assert.match(log, /"message":"The |"message":"Teknoir |"message":"msg\.to /, "the error's text was logged");
    for (const secret of SECRETS) assert.equal(log.includes(secret), false, `leaked ${secret}`);
  });
}
