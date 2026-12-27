"use strict";

const DEFAULT_RETRY_SECONDS = 60;

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

// Retry-After is a number of seconds. A date, a decimal, zero, a negative
// number or nothing at all falls back to a minute.
function parseRetryAfter(value) {
  if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) {
    return DEFAULT_RETRY_SECONDS;
  }
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_SECONDS;
}

async function readJson(res) {
  try {
    return JSON.parse(await res.text());
  } catch (e) {
    return undefined;
  }
}

// error can be {message} or a plain string.
function errorText(json) {
  const err = json && json.error;
  if (typeof err === "string") return err.trim();
  if (err && typeof err.message === "string") return err.message.trim();
  return "";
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

async function sendNotification({ url, body, timeoutMs = 10000, fetchImpl = fetch }) {
  let res;
  try {
    res = await fetchImpl(url, {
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

async function handle(res) {
  if (res.status === 202) return parseAccepted(await readJson(res));

  if (res.status === 429) {
    const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
    await res.text().catch(() => "");
    throw fail("rate_limited", `Too many notifications. Try again in ${retryAfterSeconds} seconds.`, {
      retryAfterSeconds,
    });
  }

  const json = await readJson(res);
  if (res.status === 400) {
    const reason = errorText(json);
    throw fail("invalid", reason ? `Teknoir refused the notification: ${reason}` : "Teknoir refused the notification.");
  }
  if (res.status === 403) {
    throw fail("forbidden", "This flow is not allowed to send notifications. Run it in a Devstudio in your Teknoir teamspace.");
  }
  if (res.status === 404) {
    throw fail("off", "Notifications are turned off on this platform.");
  }
  throw fail("unavailable", "Teknoir could not send the notification right now. Try again later.");
}

module.exports = { sendNotification, parseRetryAfter, DEFAULT_RETRY_SECONDS };
