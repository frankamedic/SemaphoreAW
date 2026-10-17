import { Hono } from "hono";
import QRCode from "qrcode";
import type { Context } from "./context.ts";
import { errMsg } from "./log.ts";
import { mask } from "./signal.ts";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--bg:#f6f6f4;--fg:#1d1d1b;--muted:#6b6b66;--card:#fff;--line:#e3e3de;--ok:#1f8a4c;--bad:#c2410c;--accent:#2c6bed}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe6;--muted:#9a9993;--card:#1e1e1c;--line:#2e2e2b;--ok:#4ade80;--bad:#fb923c;--accent:#7aa2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}
h1{font-size:22px;margin:0 0 4px}p.sub{color:var(--muted);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px;margin-bottom:16px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:0}dt{color:var(--muted)}dd{margin:0;font-variant-numeric:tabular-nums}
.ok{color:var(--ok)}.bad{color:var(--bad)}
button,a.btn{appearance:none;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:8px;padding:8px 14px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block;margin:4px 8px 4px 0}
a.btn.primary,button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.qr{background:#fff;padding:16px;border-radius:12px;display:inline-block}.qr svg{display:block;width:280px;height:280px}
ol{padding-left:20px}code{font-family:ui-monospace,Menlo,monospace;font-size:13px}
#msg{color:var(--muted);min-height:1.5em}
</style></head><body><main>${body}</main></body></html>`;
}

function ago(ts: number | null): string {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** Local-only admin UI on 127.0.0.1:ADMIN_PORT. The tunnel never routes here. */
export function createAdmin(ctx: Context) {
  const app = new Hono();
  const { cfg, store, signal, apns, linker, directory } = ctx;

  app.get("/healthz", async (c) => {
    const cliUp = await signal.check();
    return c.json({ relay: true, signalCli: cliUp, linked: !!signal.account, connected: signal.state.connected }, cliUp ? 200 : 503);
  });

  app.get("/", async (c) => {
    const cliUp = await signal.check();
    const version = cliUp ? await signal.version() : null;
    const devices = store.devices();
    const convs = (store.db.query("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    const msgs = (store.db.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n;
    const linked = !!signal.account;
    const body = `
<h1>Semaphore relay</h1><p class="sub">Signal for Apple Watch · v${esc(cfg.version)}</p>
<div class="card"><dl>
<dt>signal-cli</dt><dd class="${cliUp ? "ok" : "bad"}">${cliUp ? `running${version ? " · " + esc(version) : ""}` : "not reachable at " + esc(cfg.signalUrl)}</dd>
<dt>Linked account</dt><dd class="${linked ? "ok" : "bad"}">${linked ? esc(mask(signal.account)) : "not linked"}</dd>
<dt>Event stream</dt><dd class="${signal.state.connected ? "ok" : "bad"}">${signal.state.connected ? "connected" : "disconnected"} · since ${ago(signal.state.since)}</dd>
<dt>Last envelope</dt><dd>${ago(signal.state.lastEventAt)}</dd>
<dt>Push</dt><dd class="${apns.enabled ? "ok" : "bad"}">${apns.enabled ? `configured · ${devices.length} watch${devices.length === 1 ? "" : "es"} registered` : "not configured (set APNS_* in .env)"}</dd>
<dt>Stored</dt><dd>${convs} conversations · ${msgs} messages</dd>
<dt>Contacts refresh</dt><dd>${ago(directory.lastRefresh || null)}</dd>
</dl></div>
<div class="card">
${linked ? "" : `<a class="btn primary" href="/link">Link Signal</a>`}
<button onclick="post('/push-test')">Send test push</button>
<button onclick="post('/contacts/refresh')">Refresh contacts</button>
${linked ? `<a class="btn" href="/link">Re-link</a>` : ""}
<p id="msg"></p></div>
<script>
async function post(p){const m=document.getElementById('msg');m.textContent='…';
try{const r=await fetch(p,{method:'POST'});const j=await r.json();m.textContent=j.message||JSON.stringify(j);}catch(e){m.textContent=String(e)}}
</script>`;
    return c.html(page("Semaphore relay", body));
  });

  app.get("/link", async (c) => {
    let st;
    try {
      st = await linker.start();
    } catch (e) {
      return c.html(page("Link Signal", `<h1>Link Signal</h1><div class="card bad">Couldn't start linking: ${esc(errMsg(e))}<br>Is signal-cli running? <code>launchctl print gui/$(id -u)/com.semaphore.signal-cli</code></div><a class="btn" href="/link">Try again</a>`));
    }
    const svg = st.uri ? await QRCode.toString(st.uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" }) : "";
    const body = `
<h1>Link Signal</h1><p class="sub">Adds this Mac as a linked device named “${esc(cfg.linkDeviceName)}”.</p>
<div class="card">
<ol><li>On your iPhone open <b>Signal → Settings → Linked Devices</b>.</li><li>Tap <b>Link New Device</b> and scan this code.</li><li>Keep this page open until it says linked.</li></ol>
<div class="qr">${svg}</div>
<p id="msg">Waiting for your phone…</p>
<a class="btn" href="/link">New code</a> <a class="btn" href="/">Back</a>
</div>
<script>
async function poll(){try{const r=await fetch('/link/status');const j=await r.json();const m=document.getElementById('msg');
if(j.state==='linked'){m.innerHTML='<span class="ok">Linked. Contacts and groups sync over the next minute.</span>';setTimeout(()=>location.href='/',4000);return}
if(j.state==='error'){m.innerHTML='<span class="bad">'+(j.error||'Linking failed')+' — tap New code.</span>';return}}catch(e){}
setTimeout(poll,2000)}poll();
</script>`;
    return c.html(page("Link Signal", body));
  });

  app.get("/link/status", (c) => {
    const s = linker.status;
    return c.json({ state: s.state, error: s.error, account: s.account ? mask(s.account) : null });
  });

  app.post("/push-test", async (c) => {
    if (!apns.enabled) return c.json({ message: "Push isn't configured. Set APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_PATH, APNS_TOPIC." }, 400);
    const n = store.devices().length;
    if (!n) return c.json({ message: "No watch registered yet. Open Semaphore on the watch once." }, 400);
    await apns.notify({ title: "Semaphore", body: "Test push from your Mac ✅", category: "SYSTEM", data: { kind: "system" } });
    return c.json({ message: `Sent to ${store.devices().length} device(s). Check your wrist.` });
  });

  app.post("/contacts/refresh", async (c) => {
    await directory.refresh();
    const n = (store.db.query("SELECT COUNT(*) AS n FROM contacts").get() as { n: number }).n;
    return c.json({ message: `Contacts refreshed (${n} known).` });
  });

  return app;
}
