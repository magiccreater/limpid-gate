#!/usr/bin/env node
// Registers the Limpid Gate GitHub App through GitHub's manifest flow.
//
//   node scripts/t004/register-app.mjs --webhook-url https://<preview-url>/api/github/webhook
//
// Opens http://127.0.0.1:3999 for you to click "Create GitHub App" on GitHub,
// then exchanges the one-time code for the App's credentials and writes them to
// .secrets/github-app.json (mode 600). Nothing secret is printed.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const webhookUrl = args["webhook-url"];
const appName = args.name ?? "Limpid Gate";
const port = Number(args.port ?? 3999);
if (!webhookUrl?.startsWith("https://")) {
  console.error("Usage: node scripts/t004/register-app.mjs --webhook-url https://<host>/api/github/webhook [--name 'Limpid Gate']");
  process.exit(2);
}

const out = join(process.cwd(), ".secrets", "github-app.json");
if (existsSync(out) && !args.force) {
  console.error(`${out} already exists. Pass --force to register another App.`);
  process.exit(2);
}

const state = randomBytes(16).toString("hex");
const redirect = `http://127.0.0.1:${port}/callback`;

// Least privilege: read the PR and its check runs, write only our own check run.
const manifest = {
  name: appName,
  url: "https://github.com/magiccreater/limpid-gate",
  hook_attributes: { url: webhookUrl, active: true },
  redirect_url: redirect,
  public: false,
  default_permissions: { checks: "write", pull_requests: "read", contents: "read", metadata: "read" },
  default_events: ["check_run", "pull_request"],
};

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><title>Register Limpid Gate</title>
<body style="font:16px system-ui;max-width:40rem;margin:3rem auto">
<h1>Register the Limpid Gate GitHub App</h1>
<p>Webhook: <code>${escapeHtml(webhookUrl)}</code><br>Permissions: checks write; pull requests, contents, metadata read.<br>Events: check run, pull request. Private App.</p>
<form action="https://github.com/settings/apps/new?state=${state}" method="post">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button style="font-size:1.1rem;padding:.6rem 1.2rem">Continue to GitHub</button></form>
<p>If GitHub says the name is taken, change it on GitHub's page before creating.</p></body>`);
    return;
  }
  if (url.pathname === "/callback") {
    if (url.searchParams.get("state") !== state || !url.searchParams.get("code")) {
      res.writeHead(400).end("State mismatch or missing code.");
      return;
    }
    const r = await fetch(`https://api.github.com/app-manifests/${url.searchParams.get("code")}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "limpid-gate-setup" },
    });
    if (!r.ok) {
      res.writeHead(502).end(`GitHub refused the code: ${r.status}`);
      console.error(`Conversion failed: ${r.status} ${await r.text()}`);
      server.close();
      process.exitCode = 1;
      return;
    }
    const app = await r.json();
    mkdirSync(join(process.cwd(), ".secrets"), { recursive: true, mode: 0o700 });
    writeFileSync(
      out,
      JSON.stringify({ id: app.id, slug: app.slug, name: app.name, pem: app.pem, webhook_secret: app.webhook_secret }, null, 2),
      { mode: 0o600 },
    );
    const install = `https://github.com/apps/${app.slug}/installations/new`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;max-width:40rem;margin:3rem auto">
<h1>Created "${escapeHtml(app.name)}"</h1><p>Credentials saved to <code>.secrets/github-app.json</code>.</p>
<p><b>Next:</b> <a href="${install}">install it</a> on <b>only</b> <code>magiccreater/limpid-gate-demo</code>.</p></body>`);
    console.log(`Created App "${app.name}" (id ${app.id}, slug ${app.slug}). Credentials: .secrets/github-app.json`);
    console.log(`Install it on magiccreater/limpid-gate-demo only: ${install}`);
    server.close();
    return;
  }
  res.writeHead(404).end();
});

server.listen(port, "127.0.0.1", () => console.log(`Open http://127.0.0.1:${port} and click "Continue to GitHub".`));
