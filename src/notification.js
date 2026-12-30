"use strict";

const { createHash } = require("node:crypto");
const { sendNotification } = require("./client");

const DEFAULT_URL = "http://backstage-api.teknoir-system.svc.cluster.local/api/device/notify";
const DEFAULT_INTERVAL = 60;
const MAX_INTERVAL = 86400;
const MAX_RECIPIENTS = 20;
const MAX_EMAIL = 254;
const MAX_TITLE = 80;
const MAX_MESSAGE = 200;
const MAX_LINK = 200;
// How long the node waits after a failed call, so a busy flow does not call a
// service that is down or switched off once per message.
const FAILURE_PAUSE_MS = 10000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const EMAIL = /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]+$/;

// An error the flow author can fix. statusText is shown under the node.
class InputError extends Error {
  constructor(message, statusText = "not valid") {
    super(message);
    this.statusText = statusText;
  }
}

const CLIENT_STATUS = {
  invalid: "not valid",
  forbidden: "not allowed here",
  off: "notifications are off",
  unavailable: "could not send",
};

function clock(ms) {
  return `${new Date(ms).toISOString().slice(11, 19)} UTC`;
}

// Teknoir shortens long text and says so, but refuses a large request. One
// character over the limit is enough for it to do both.
function clip(text, max) {
  return Array.from(text.slice(0, 2 * (max + 1))).slice(0, max + 1).join("");
}

function parseInterval(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_INTERVAL;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= MAX_INTERVAL ? n : DEFAULT_INTERVAL;
}

function isScalar(v) {
  return ["string", "number", "boolean"].includes(typeof v);
}

function parseTitle(value) {
  if (value === undefined || value === null) throw new InputError("Set a title for the notification.", "no title");
  if (!isScalar(value)) {
    throw new InputError("The title is not text. Choose a text property, for example msg.topic.");
  }
  const title = String(value).trim();
  if (!title) throw new InputError("Set a title for the notification.", "no title");
  return clip(title, MAX_TITLE);
}

function parseMessage(value) {
  if (value === undefined || value === null) return undefined;
  if (!isScalar(value)) {
    throw new InputError("The message is not text. Choose a text property, for example msg.payload.text.");
  }
  const text = String(value).trim();
  return text ? clip(text, MAX_MESSAGE) : undefined;
}

function splitList(value, source) {
  if (typeof value === "string") return value.split(",");
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
  throw new InputError(`${source} must be an email address, a comma-separated list or an array of strings.`);
}

function isUnset(v) {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

function parseRecipients(value, source) {
  const seen = new Set();
  for (const entry of splitList(value ?? "", source)) {
    const email = entry.trim().toLowerCase();
    if (!email) continue;
    if (email.length > MAX_EMAIL || !EMAIL.test(email)) throw new InputError(`${source} has an entry that is not an email address.`);
    seen.add(email);
  }
  if (seen.size === 0) throw new InputError(`${source} has no email address.`);
  if (seen.size > MAX_RECIPIENTS) {
    throw new InputError(`${source} has ${seen.size} addresses. At most ${MAX_RECIPIENTS} are allowed.`);
  }
  return [...seen];
}

function parseLink(field, msgLink) {
  let link = typeof field === "string" ? field.trim() : "";
  if (!link && typeof msgLink === "string") link = msgLink.trim();
  if (!link) return undefined;
  const notPath = "The link must be a path on the Teknoir site that starts with a single /, for example /robots.";
  if (!link.startsWith("/") || link.startsWith("//") || link.includes("\\")) throw new InputError(notPath);
  // The URL parser would drop a tab or a line break without a word, and open another page.
  if (/[\x00-\x1f\x7f-\x9f]/.test(link)) throw new InputError("The link has a line break, a tab or another control character in it.");
  // Sent as a browser writes it, so a space or a letter with an accent works. The rest are Teknoir's own rules: it
  // counts the length the same way, and looks at the path decoded twice.
  let path;
  let spellings;
  try {
    const url = new URL(link, "https://teknoir.invalid");
    path = `${url.pathname}${url.search}${url.hash}`;
    const once = decodeURIComponent(url.pathname);
    spellings = [url.pathname, once, decodeURIComponent(once)];
  } catch {
    throw new InputError("The link has a % that cannot be used. Only escapes such as %20 work.");
  }
  if (spellings.some((p) => p.startsWith("//"))) throw new InputError(notPath);
  if (spellings.some((p) => /^\/(api|oauth2)(\/|$)/i.test(p))) throw new InputError("The link must open a page, not /api or /oauth2.");
  if (path.length > MAX_LINK) {
    throw new InputError(`The link is longer than ${MAX_LINK} characters. A space or a special character counts as three or more.`);
  }
  return path;
}

// Hashed: an id inside nested subflows is longer than a tag may be.
function replaceTag(nodeId) {
  return `node-${createHash("sha256").update(String(nodeId)).digest("hex").slice(0, 32)}`;
}

function sentStatus(recipients) {
  if (recipients === 0) return { fill: "grey", shape: "ring", text: "nobody has notifications on" };
  const text = recipients === 1 ? "sent to 1 person" : `sent to ${recipients} people`;
  return { fill: "green", shape: "dot", text };
}

module.exports = function (RED) {
  function evaluate(value, type, node, msg) {
    if (isUnset(value)) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      RED.util.evaluateNodeProperty(value, type, node, msg, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }

  async function evaluateField(what, value, type, node, msg) {
    try {
      return await evaluate(value, type, node, msg);
    } catch (e) {
      // e.message can quote the value it failed on, and errors are logged.
      const code = /^[A-Z][A-Z0-9_]{1,30}$/.test(e.code) ? ` (${e.code})` : "";
      throw new InputError(`The ${what} could not be read. Check its property or expression${code}.`);
    }
  }

  function TeknoirNotification(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const interval = parseInterval(config.interval);
    const tag = config.replace === true || config.replace === "true" ? replaceTag(node.id) : undefined;

    let closed = false;
    let busy = false;
    // Why messages are held back: the interval, a failed call, or Teknoir's
    // "too many". The status of the last two stays, because it says why.
    let quietUntil = 0;
    let pauseUntil = 0;
    let limitUntil = 0;
    let holdStatusShown = false;
    let holdTimer;

    function setStatus(status) {
      if (closed) return;
      holdStatusShown = false;
      node.status(status);
    }

    // The hold status is cleared again when the hold is over.
    function showHold(status, until) {
      if (closed) return;
      node.status(status);
      holdStatusShown = true;
      clearTimeout(holdTimer);
      const wait = Math.min(Math.max(until - Date.now(), 0) + 50, MAX_TIMER_MS);
      holdTimer = setTimeout(() => {
        if (holdStatusShown) setStatus({});
      }, wait);
      holdTimer.unref();
    }

    function isHeld() {
      return Date.now() < Math.max(quietUntil, pauseUntil, limitUntil) || (interval > 0 && busy);
    }

    function holdBack() {
      const now = Date.now();
      if (now < quietUntil && now >= Math.max(pauseUntil, limitUntil)) {
        showHold({ fill: "yellow", shape: "ring", text: `held back until ${clock(quietUntil)}` }, quietUntil);
      }
    }

    // "Everyone" is only ever a choice in the editor, never what is left when
    // addresses are missing: Node-RED's Change node deletes msg.to when its
    // lookup finds nothing.
    async function recipients(msg) {
      switch (config.toType) {
        case "all":
          return undefined;
        case "str":
          return parseRecipients(config.to, "The To field");
        case "msg":
          return parseRecipients(await evaluateField("list of addresses", config.to, "msg", node, msg), `msg.${config.to}`);
        default:
          throw new InputError("Choose who gets the notification in the To field.");
      }
    }

    async function buildRequest(msg) {
      const [rawTitle, rawMessage] = await Promise.all([
        evaluateField("title", config.title, config.titleType || "str", node, msg),
        evaluateField("message", config.message, config.messageType || "msg", node, msg),
      ]);
      const body = { title: parseTitle(rawTitle) };
      const message = parseMessage(rawMessage);
      if (message) body.message = message;
      const to = await recipients(msg);
      if (to) body.to = to;
      const link = parseLink(config.link, msg.link);
      if (link) body.link = link;
      if (tag) body.tag = tag;
      return body;
    }

    function failed(err) {
      if (err instanceof InputError) return setStatus({ fill: "red", shape: "ring", text: err.statusText });
      if (err.code === "rate_limited") {
        limitUntil = Math.max(limitUntil, Date.now() + err.retryAfterSeconds * 1000);
        return showHold({ fill: "yellow", shape: "ring", text: `too many, held back until ${clock(limitUntil)}` }, limitUntil);
      }
      pauseUntil = Date.now() + FAILURE_PAUSE_MS;
      if (Date.now() >= limitUntil) {
        setStatus({ fill: "red", shape: "ring", text: CLIENT_STATUS[err.code] || "could not send" });
      }
    }

    async function handle(msg) {
      const body = await buildRequest(msg);
      // Checked again here: only a valid message takes the turn, so a bad one
      // never costs the next one its notification.
      if (closed || isHeld()) {
        holdBack();
        return undefined;
      }
      busy = true;
      try {
        return await sendNotification({ url: process.env.TEKNOIR_NOTIFY_URL || DEFAULT_URL, body });
      } finally {
        busy = false;
      }
    }

    node.on("input", async (msg, send, done) => {
      if (isHeld()) {
        holdBack();
        return done();
      }
      let result;
      try {
        result = await handle(msg);
      } catch (err) {
        if (closed) return;
        failed(err);
        return done(err);
      }
      // An answer that arrives after a redeploy belongs to a node that is gone.
      if (closed) return;
      if (result) {
        pauseUntil = 0;
        if (interval > 0) quietUntil = Date.now() + interval * 1000;
        if (Date.now() >= limitUntil) setStatus(sentStatus(result.recipients));
        msg.notification = { recipients: result.recipients, truncated: result.truncated };
        send(msg);
      }
      done();
    });

    node.on("close", () => {
      closed = true;
      clearTimeout(holdTimer);
      node.status({});
    });
  }

  RED.nodes.registerType("teknoir-notification", TeknoirNotification);
};
