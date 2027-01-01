#!/usr/bin/env node
// The control runner's side of the token broker (docs/token-broker.md): makes a job's tickets before the
// agent job, and ends them after it.
//
//   broker-grant.mjs grant --repo owner/name [--allowed "a/b,c/d"] [--review] [--minutes N]
//                          [--board-owner O --board-number N --board-field F --board-url URL]
//   broker-grant.mjs revoke          the ticket comes from $AIQ_BROKER_TICKET
//
// Outputs (to $GITHUB_OUTPUT): grant: ticket, post_ticket. revoke: busy=true when another job that has
// begun works on the same board item, so its column must stay.
// AIQ_BROKER_SOCKET: the broker's control socket (default /run/aiq-broker/control.sock).
import fs from "node:fs";
import http from "node:http";

const arg = (n, d = "") => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] ?? d : d; };
const fail = (m) => { console.log(`::error title=Token broker::${String(m).replace(/[\r\n]+/g, " ")}`); process.exit(1); };
const output = (o) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join("")); };

function call(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: process.env.AIQ_BROKER_SOCKET || "/run/aiq-broker/control.sock", path: url, method: "POST", timeout: 20000 }, (res) => {
      let s = "";
      res.on("data", (c) => (s += c));
      res.on("end", () => {
        let j = {};
        try { j = JSON.parse(s); } catch { /* not JSON */ }
        if (res.statusCode === 200) resolve(j); else reject(new Error(j.error || `HTTP ${res.statusCode}`));
      });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const op = process.argv[2];
try {
  if (op === "grant") {
    const repo = arg("--repo");
    const allowed = arg("--allowed").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (allowed.length && !allowed.includes(repo.toLowerCase())) fail(`${repo} is not in allowed_repos`);
    const url = arg("--board-url");
    const board = arg("--board-owner") && url
      ? { owner: arg("--board-owner"), number: arg("--board-number"), field: arg("--board-field", "Agent"), url } : null;
    const r = await call("/grant", { repo, review: process.argv.includes("--review"), minutes: Number(arg("--minutes", "180")), board });
    output({ ticket: r.ticket, post_ticket: r.post_ticket });
    console.log(`broker-grant: this job may get tokens for ${repo}`);
  } else if (op === "revoke") {
    if (!process.env.AIQ_BROKER_TICKET) { console.log("broker-grant: no ticket to end"); process.exit(0); }
    const r = await call("/revoke", { ticket: process.env.AIQ_BROKER_TICKET });
    output({ busy: r.busy === true });
    console.log(`broker-grant: ${r.revoked ? "the job's tickets have ended" : "the ticket had already ended"}${r.busy ? "; another job is on this item" : ""}`);
  } else fail("usage: broker-grant.mjs grant|revoke");
} catch (e) {
  fail(`${op}: ${e.message}`);
}
