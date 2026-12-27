"use strict";

const DEFAULT_RETRY_SECONDS = 60;
const MAX_RETRY_SECONDS = 86400;

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

// Retry-After is a number of seconds. A date, a decimal, zero, a negative
// number or nothing at all falls back to a minute. A day is the most.
function parseRetryAfter(value) {
  if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) {
    return DEFAULT_RETRY_SECONDS;
  }
  const seconds = Number(value);
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_SECONDS) : DEFAULT_RETRY_SECONDS;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return undefined;
  }
}

function isCount(n) {
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}

function parseAccepted(json) {
  if (!json || !isCount(json.recipients) || typeof json.truncated !== "boolean") {
    throw fail("unavailable", "Teknoir sent an answer this node does not understand.");
  }
  return { recipients: json.recipients, truncated: json.truncated };
}

async function sendNotification({ url, body, timeoutMs = 10000 }) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    throw fail(
      "unavailable",
      timedOut
        ? "Teknoir did not answer in time. Try again later."
        : "Could not reach Teknoir to send the notification. Try again later."
    );
  }

  try {
    return await handle(res);
  } catch (e) {
    if (e.code) throw e;
    // The body stalled or broke after the headers arrived.
    throw fail("unavailable", "Teknoir did not finish its answer. Try again later.");
  }
}

// The answer's own error text never goes into an error: it could repeat the
// message or an address, and errors are logged.
async function handle(res) {
  const text = await res.text();
  switch (res.status) {
    case 202:
      return parseAccepted(parseJson(text));
    case 400:
      throw fail("invalid", "Teknoir refused the notification. Check the title, message, addresses and link.");
    case 403:
      throw fail("forbidden", "This flow is not allowed to send notifications. Run it in a Devstudio in your Teknoir teamspace.");
    case 404:
      throw fail("off", "Notifications are turned off on this platform.");
    case 413:
      throw fail("invalid", "The notification is too long.");
    case 429: {
      const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
      throw fail("rate_limited", `Too many notifications. Try again in ${retryAfterSeconds} seconds.`, { retryAfterSeconds });
    }
    default:
      throw fail("unavailable", "Teknoir could not send the notification right now. Try again later.");
  }
}

module.exports = { sendNotification, parseRetryAfter };
