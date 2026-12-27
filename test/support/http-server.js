"use strict";

const http = require("node:http");

// A local server on 127.0.0.1 that records every request it gets.
async function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, text: data };
      try {
        entry.json = JSON.parse(data);
      } catch (e) {
        entry.json = undefined;
      }
      requests.push(entry);
      handler(req, res, entry);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/api/device/notify`,
    requests,
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function reply(res, status, json, headers = {}) {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(text);
}

const accepted = (recipients = 3, truncated = false) => (req, res) => reply(res, 202, { recipients, truncated });

module.exports = { startServer, reply, accepted };
