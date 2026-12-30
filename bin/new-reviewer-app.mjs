#!/usr/bin/env node
// Creates the reviewer App that auto-merge trusts (docs/architecture.md, "Auto-merge") and stores its
// id and key in the control repo's environment. GitHub only lets a person create an App, in a browser:
// this opens a local page whose button sends GitHub the settings, so nothing has to be typed or
// downloaded. The key goes from GitHub straight to `gh secret set`; it is never printed or written to disk.
//
//   new-reviewer-app.mjs --control owner/control-repo [--name my-reviewer] [--org ORG] [--public] [--port N]
//
// Run it on your own computer, not on a runner host: the App's private key passes through this process, and
// an agent there could read it, or the local page.
//
// --org: the App belongs to that organization instead of you. Needed when your repos belong to one: without
//   --public, an App can only be installed on its owner.
// --public: it can be installed on other accounts too. Needed when your repos have different owners.
//   Installing it gives the App access to that account's repos, and nobody else gets access to yours.
// It replaces the reviewer secrets that are there. Afterwards install the App, then set AIQ_REVIEWER_LOGIN.
import { randomBytes } from "node:crypto";
import http from "node:http";
import { parseArgs } from "node:util";
import { ghFailure, runGh } from "../lib/gh-run.mjs";

const ENVIRONMENT = "ai-queue-reviewer";
function die(msg) {
  console.error(`new-reviewer-app: ${msg}`);
  process.exit(1);
}
let args;
try {
  // Strict: a misspelled or unfinished option must not end in an App with other settings.
  args = parseArgs({ options: { control: { type: "string" }, name: { type: "string" }, org: { type: "string" }, public: { type: "boolean" }, port: { type: "string" } } }).values;
} catch (e) {
  die(e.message);
}
const { control = "", name = "ai-queue-reviewer", org, port = "0" } = args;
const isPublic = args.public === true;
const github = process.env.AIQ_GITHUB_URL || "https://github.com"; // tests only, like the next one
const api = process.env.AIQ_GITHUB_API || "https://api.github.com";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(control)) die("--control must be owner/name");
if (!/^[A-Za-z0-9 -]{1,34}$/.test(name)) die("--name: up to 34 letters, digits, spaces and dashes");
if (org !== undefined && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(org)) die("--org must be a login");
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) die("--port must be a number up to 65535");
const appsUrl = `${github}${org ? `/organizations/${org}` : ""}/settings/apps`;
const owner = org ? `the organization ${org}` : "your own GitHub account (the one signed in in the browser)";
const reach = isPublic ? "other accounts can install it too" : "it can be installed there and nowhere else";

const gh = (args, opts) => runGh([process.env.AIQ_GH || "gh"], args, opts);
// Before the App exists: a failure later would leave an App whose key nobody has.
const env = gh(["api", `repos/${control}/environments/${ENVIRONMENT}`, "--silent"]);
if (env.status !== 0) die(`${control} needs an environment "${ENVIRONMENT}" first (template README, "Auto-merge"; if your plan has none for private repos, set the App up by hand, as described there). ${ghFailure(env, "gh api")}`);
// Reading the environment, or its public key, needs less access than writing: only a write shows it works.
const PROBE = "AIQ_REVIEWER_PREFLIGHT";
const probe = gh(["secret", "set", PROBE, "-R", control, "--env", ENVIRONMENT], { input: "preflight" });
if (probe.status !== 0) die(`this gh login can't set secrets in ${control}, environment ${ENVIRONMENT}, so nothing was created. ${ghFailure(probe, "gh secret set")}`);
const removed = gh(["secret", "delete", PROBE, "-R", control, "--env", ENVIRONMENT]);
if (removed.status !== 0) console.error(`new-reviewer-app: delete the test secret ${PROBE} yourself. ${ghFailure(removed, "gh secret delete")}`);

const state = randomBytes(16).toString("hex");
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (body) => `<!doctype html><meta charset="utf-8"><title>Reviewer App</title><meta name="viewport" content="width=device-width">
<style>body{font:18px/1.5 system-ui;max-width:34em;margin:3em auto;padding:0 1em}button{font:inherit;padding:.6em 1.2em}</style>${body}`;

function setSecret(key, value) {
  const r = gh(["secret", "set", key, "-R", control, "--env", ENVIRONMENT], { input: value });
  if (r.status !== 0) throw new Error(ghFailure(r, `gh secret set ${key}`));
}

async function convert(code) {
  try {
    const res = await fetch(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json" } });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the new App`);
    const app = await res.json();
    if (!app.id || !app.slug || !app.pem) throw new Error("GitHub's answer has no App id, name or key");
    return app;
  } catch (e) {
    throw new Error(`${e.message}. The App may exist already: look for it (suggested name "${name}") at ${appsUrl}, then delete it, or create a new key there and set the secrets by hand.`);
  }
}

async function create(code) {
  const app = await convert(code);
  let idStored = false;
  try {
    setSecret("AIQ_REVIEWER_APP_ID", String(app.id));
    idStored = true;
    setSecret("AIQ_REVIEWER_APP_PRIVATE_KEY", app.pem);
  } catch (e) {
    const partial = idStored ? ` ${control} now has the new App's id but not its key.` : "";
    throw new Error(`${e.message}.${partial} The App ${app.slug} (id ${app.id}) exists: create a new key at ${appsUrl}/${app.slug} and set AIQ_REVIEWER_APP_ID and AIQ_REVIEWER_APP_PRIVATE_KEY by hand.`);
  }
  return { slug: app.slug, install: `${github}/apps/${app.slug}/installations/new` };
}

let used = false;
const server = http.createServer(async (req, res) => {
  // Not new URL(req.url, base): "//" throws there, and that would end the script.
  const url = URL.canParse(`http://127.0.0.1${req.url}`) ? new URL(`http://127.0.0.1${req.url}`) : new URL("http://127.0.0.1/unknown");
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store" });
    res.end(page(body));
  };
  if (url.pathname === "/") {
    const manifest = {
      name, url: `${github}/${control}`, public: isPublic, redirect_url: `http://127.0.0.1:${server.address().port}/created`,
      default_permissions: { pull_requests: "write" }, default_events: [],
      hook_attributes: { url: "https://example.com/unused", active: false },
    };
    const to = `${appsUrl}/new?state=${state}`;
    return send(200, `<h1>Create the reviewer App</h1><p>It can read and review pull requests, and nothing else. Its id and key are stored in <b>${escape(control)}</b>, in place of the reviewer that's there now.</p>
<p>The App will belong to <b>${escape(owner)}</b>; ${reach}.</p>
<form method="post" action="${escape(to)}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>Continue on GitHub</button></form>`);
  }
  if (url.pathname !== "/created") return send(404, "<p>Nothing here.</p>");
  if (url.searchParams.get("state") !== state || !url.searchParams.get("code")) return send(400, "<p>This link isn't from the page this script opened.</p>");
  if (used) return send(409, "<p>Already done. See the terminal.</p>");
  used = true;
  // Once the answer is out, drop every connection: an idle one from the browser would keep the script running.
  res.on("finish", () => server.closeAllConnections());
  try {
    const { slug, install } = await create(url.searchParams.get("code"));
    send(200, `<h1>${escape(slug)} is ready</h1><p>Its key is stored. Now <a href="${escape(install)}">install it</a> on every account that has repos to review, and pick only those repos.</p>`);
    console.log(`new-reviewer-app: created ${slug}[bot]; its id and key are in ${control}, environment ${ENVIRONMENT}`);
    console.log(`Install it: ${install}`);
    console.log(`Then: gh variable set AIQ_REVIEWER_LOGIN -R ${control} --body "${slug}[bot]"`);
    server.close();
  } catch (e) {
    send(500, `<p>${escape(e.message)}</p>`);
    console.error(`new-reviewer-app: ${e.message}`);
    process.exitCode = 1;
    server.close();
  }
});
server.on("error", (e) => die(e.message));
server.listen(Number(port), "127.0.0.1", () => {
  console.log(`The App will belong to ${owner}; ${reach}. Wrong? Stop now and see --org and --public.`);
  console.log(`Run this on your own computer, not on a runner host. Open http://127.0.0.1:${server.address().port}/`);
});
