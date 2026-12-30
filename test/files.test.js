"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");

test("the example flow is valid JSON and uses only core types plus teknoir-notification", () => {
  const flow = JSON.parse(read("examples", "notify-when-a-value-is-high.json"));
  const core = new Set(["tab", "inject", "switch", "debug", "catch", "teknoir-notification"]);
  assert.ok(Array.isArray(flow) && flow.length > 0);
  const ids = new Set(flow.map((n) => n.id));
  assert.equal(ids.size, flow.length, "ids are unique");
  for (const n of flow) {
    assert.ok(core.has(n.type), `unexpected type ${n.type}`);
    for (const wire of n.wires || []) for (const target of wire) assert.ok(ids.has(target), `wire to ${target}`);
  }
  assert.equal(flow.filter((n) => n.type === "teknoir-notification").length, 1);
  assert.equal(flow.filter((n) => n.type === "catch").length, 1);
});

// Runs the editor script with a small stand-in for the editor and returns what it registers.
function loadEditorDefinition() {
  const html = read("src", "notification.html");
  const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
  let registered;
  const jq = () => ({ val: () => "", typedInput: () => {} });
  const RED = {
    nodes: { registerType: (type, def) => (registered = { type, def }) },
    validators: { typedInput: () => () => true },
  };
  vm.runInNewContext(script, { RED, $: jq, URL });
  return { html, ...registered };
}

test("the palette icon exists", () => {
  const { def } = loadEditorDefinition();
  assert.ok(fs.existsSync(path.join(root, "src", "icons", def.icon)));
});

test("every default has a matching form input id", () => {
  const { html, def } = loadEditorDefinition();
  const template = html.match(/data-template-name="teknoir-notification">([\s\S]*?)<\/script>/)[1];
  for (const key of Object.keys(def.defaults)) {
    assert.match(template, new RegExp(`id="node-input-${key}"`), `no input for ${key}`);
  }
});

test("the editor label is the name, else a literal title, else notification", () => {
  const { def } = loadEditorDefinition();
  assert.equal(def.label.call({ name: "Alarm", title: "T", titleType: "str" }), "Alarm");
  assert.equal(def.label.call({ name: "", title: "Pump is high", titleType: "str" }), "Pump is high");
  assert.equal(def.label.call({ name: "", title: "topic", titleType: "msg" }), "notification");
  assert.equal(def.label.call({ name: "", title: "", titleType: "str" }), "notification");
});

test("the editor validates title, addresses, link and interval", () => {
  const { def } = loadEditorDefinition();
  const d = def.defaults;
  const ok = (field, v, node = {}) => d[field].validate.call(node, v) === true;

  assert.equal(ok("title", "Hi"), true);
  assert.equal(ok("title", "   "), false);
  assert.equal(ok("title", ""), false);

  const str = { toType: "str" };
  for (const toType of [undefined, "env"]) assert.equal(ok("to", "a@b.co", { toType }), false, "as the runtime does");
  assert.equal(ok("to", "to", { toType: "msg" }), true);
  assert.equal(ok("to", "a@b.co", { toType: "msg" }), false);
  assert.equal(ok("to", "", { toType: "all" }), true);
  assert.equal(ok("to", "a@b.co, c@d.io", str), true);
  for (const bad of ["", " ,, ", "a@b.co, nope", `${"a".repeat(250)}@b.co`]) assert.equal(ok("to", bad, str), false, bad);
  const many = (n) => Array.from({ length: n }, (_, k) => `u${k}@x.io`).join(",");
  assert.equal(ok("to", many(20), str), true);
  assert.equal(ok("to", many(21), str), false);

  assert.equal(ok("link", ""), true);
  assert.equal(ok("link", "/robots"), true);
  assert.equal(ok("link", "robots"), false);
  assert.equal(ok("link", " /robots "), true);
  assert.equal(ok("link", null), true);
  assert.equal(ok("link", "/robots/lab 1"), true);
  for (const bad of ["//evil.example", "/\\evil.example", "/api/x", "/x/../api/y", "/x/..//y", "/OAuth2/x", "/robots/100%", "/robots/100%25", "/ro\tbots", "/\n/evil.example/x", `/${"x".repeat(200)}`, `/${"\xe9".repeat(40)}`]) {
    assert.equal(ok("link", bad), false, bad);
  }

  for (const good of [0, 60, "60", 86400]) assert.equal(ok("interval", good), true, String(good));
  for (const bad of [-1, 1.5, 86401, "", "abc"]) assert.equal(ok("interval", bad), false, String(bad));

  assert.equal(typeof d.title.validate.call({}, "", true), "string", "gives a reason when asked for one");
});

test("package.json points at the node file and the files exist", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(pkg["node-red"].nodes, { "teknoir-notification": "src/notification.js" });
  assert.equal(pkg.dependencies, undefined);
  for (const file of Object.values(pkg["node-red"].nodes)) assert.ok(fs.existsSync(path.join(root, file)));
});

test("the example flow loads in Node-RED and its notification node starts", async () => {
  const helper = require("node-red-node-test-helper");
  helper.init(require.resolve("node-red"));
  const flow = JSON.parse(read("examples", "notify-when-a-value-is-high.json"));
  try {
    const core = (file) => require(path.join(root, "node_modules/@node-red/nodes/core", file));
    const nodes = [core("common/20-inject.js"), core("function/10-switch.js"), core("common/21-debug.js"), require("../src/notification")];
    await helper.load(nodes, flow);
    for (const n of flow.filter((x) => x.type !== "tab")) assert.ok(helper.getNode(n.id), `${n.type} ${n.id} did not start`);
    const node = helper.getNode("a1f0c3d2e4b50004");
    assert.equal(node.type, "teknoir-notification");
  } finally {
    await helper.unload();
  }
});
