"use strict";

const { sendNotification } = require("./client");

const DEFAULT_URL = "http://backstage-api.teknoir-system.svc.cluster.local/api/device/notify";
const DEFAULT_INTERVAL = 60;
const MAX_INTERVAL = 86400;
const MAX_RECIPIENTS = 20;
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

function pad(n) {
  return String(n).padStart(2, "0");
}

function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
  return title;
}

function parseMessage(value) {
  if (value === undefined || value === null) return undefined;
  if (!isScalar(value)) {
    throw new InputError("The message is not text. Choose a text property, for example msg.payload.text.");
  }
  const text = String(value);
  return text.trim() ? text : undefined;
}

function splitList(value, source) {
  if (typeof value === "string") return value.split(",");
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
  throw new InputError(`${source} must be an email address, a comma-separated list or an array of strings.`);
}

function isUnset(v) {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

// The field wins over msg.to. Nothing set means everyone in the teamspace
// (returns undefined). A list that was set but holds no address is an error,
// so an empty lookup never turns into a notification to everyone.
function parseRecipients(field, msgTo) {
  let source = "The To field";
  let raw = field;
  if (isUnset(raw)) {
    source = "msg.to";
    raw = msgTo;
  }
  if (isUnset(raw)) return undefined;

  const seen = new Set();
  for (const entry of splitList(raw, source)) {
    const email = entry.trim().toLowerCase();
    if (!email) continue;
    if (!EMAIL.test(email)) throw new InputError(`${source} has an entry that is not an email address.`);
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
  if (!link.startsWith("/") || link.startsWith("//") || link.startsWith("/\\")) {
    throw new InputError("The link must be a path on the Teknoir site that starts with a single /, for example /robots.");
  }
  return link;
}

function replaceTag(nodeId) {
  return ("node-" + String(nodeId).replace(/[^a-z0-9-]/g, "")).slice(0, 40);
}

function sentStatus(recipients) {
  if (recipients === 0) return { fill: "grey", shape: "ring", text: "nobody has notifications on" };
  const text = recipients === 1 ? "sent to 1 person" : `sent to ${recipients} people`;
  return { fill: "green", shape: "dot", text };
}

module.exports = function (RED) {
  function evaluate(value, type, node, msg) {
    if (type !== "str" && isUnset(value)) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      RED.util.evaluateNodeProperty(value, type, node, msg, (err, result) => (err ? reject(err) : resolve(result)));
    });
  }

  async function evaluateField(what, value, type, node, msg) {
    try {
      return await evaluate(value, type, node, msg);
    } catch (e) {
      throw new InputError(`The ${what} could not be read: ${e.message}`);
    }
  }

  function TeknoirNotification(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    const interval = parseInterval(config.interval);
    const tag = config.replace === true || config.replace === "true" ? replaceTag(node.id) : undefined;

    let closed = false;
    let busy = false;
    let holdUntil = 0;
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
      return Date.now() < holdUntil || (interval > 0 && busy);
    }

    function holdBack() {
      if (Date.now() < holdUntil) {
        showHold({ fill: "yellow", shape: "ring", text: `held back until ${clock(holdUntil)}` }, holdUntil);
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
      const to = parseRecipients(config.to, msg.to);
      if (to) body.to = to;
      const link = parseLink(config.link, msg.link);
      if (link) body.link = link;
      if (tag) body.tag = tag;
      return body;
    }

    function failed(err) {
      if (err instanceof InputError) return setStatus({ fill: "red", shape: "ring", text: err.statusText });
      if (err.code === "rate_limited") {
        holdUntil = Math.max(holdUntil, Date.now() + err.retryAfterSeconds * 1000);
        const minutes = Math.ceil(err.retryAfterSeconds / 60);
        return showHold({ fill: "yellow", shape: "ring", text: `too many, try again in ${minutes} min` }, holdUntil);
      }
      setStatus({ fill: "red", shape: "ring", text: CLIENT_STATUS[err.code] || "could not send" });
    }

    async function handle(msg, send, done) {
      let result;
      try {
        const body = await buildRequest(msg);
        if (closed) return done();
        result = await sendNotification({ url: process.env.TEKNOIR_NOTIFY_URL || DEFAULT_URL, body });
      } catch (err) {
        busy = false;
        if (closed) return done();
        failed(err);
        return done(err);
      }
      busy = false;
      if (closed) return done();
      if (interval > 0) holdUntil = Date.now() + interval * 1000;
      setStatus(sentStatus(result.recipients));
      msg.notification = { recipients: result.recipients, truncated: result.truncated };
      send(msg);
      done();
    }

    node.on("input", (msg, send, done) => {
      if (isHeld()) {
        holdBack();
        return done();
      }
      busy = true;
      handle(msg, send, done)
        .catch((err) => {
          busy = false;
          done(err);
        });
    });

    node.on("close", () => {
      closed = true;
      clearTimeout(holdTimer);
    });
  }

  RED.nodes.registerType("teknoir-notification", TeknoirNotification);
};
