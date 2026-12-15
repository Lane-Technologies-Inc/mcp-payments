/**
 * @file Self-contained SEP-1865 MCP Apps HTML resources (`text/html;profile=mcp-app`) for the rec court MCP server:
 * park explorer, interactive court availability grid, booking cart / Lane payment handoff / receipt card, and Rec.us
 * account readiness card.
 */

import {createHash} from 'node:crypto';

/** Standard MCP Apps HTML MIME type (`@modelcontextprotocol/ext-apps` / `mcp-use`). */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** Descriptor for one content-hashed MCP App UI resource registered on the MCP server. */
export type RecCourtUiResource = {
  readonly id: 'parks' | 'availability' | 'booking' | 'account';
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly uri: string;
  readonly html: string;
  readonly csp: {
    readonly resourceDomains: readonly string[];
  };
};

const IMAGE_RESOURCE_DOMAINS: readonly string[] = [
  'https://*.rec.us',
  'https://*.googleusercontent.com',
  'https://*.cloudfront.net',
  'https://storage.googleapis.com',
];

const SHARED_CSS = `
:root {
  color-scheme: light;
  --bg: #ffffff;
  --surface: #f8fafc;
  --surface-2: #f1f5f9;
  --text: #0f172a;
  --muted: #475569;
  --subtle: #64748b;
  --border: #e2e8f0;
  --accent: #1201ff;
  --accent-hover: #0e00cc;
  --accent-soft: #eef2ff;
  --accent-text: #ffffff;
  --ok: #047857;
  --ok-bg: #ecfdf5;
  --ok-border: #a7f3d0;
  --warn: #b45309;
  --warn-bg: #fffbeb;
  --warn-border: #fde68a;
  --err: #b91c1c;
  --err-bg: #fef2f2;
  --err-border: #fecaca;
  --radius: 12px;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --bg: #0b0d14;
  --surface: #131724;
  --surface-2: #1c2235;
  --text: #f8fafc;
  --muted: #cbd5e1;
  --subtle: #94a3b8;
  --border: #273049;
  --accent: #6366f1;
  --accent-hover: #4f46e5;
  --accent-soft: #1e1b4b;
  --accent-text: #ffffff;
  --ok: #34d399;
  --ok-bg: #06281f;
  --ok-border: #065f46;
  --warn: #fbbf24;
  --warn-bg: #2a1f07;
  --warn-border: #78350f;
  --err: #f87171;
  --err-bg: #2d0f13;
  --err-border: #7f1d1d;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #0b0d14;
    --surface: #131724;
    --surface-2: #1c2235;
    --text: #f8fafc;
    --muted: #cbd5e1;
    --subtle: #94a3b8;
    --border: #273049;
    --accent: #6366f1;
    --accent-hover: #4f46e5;
    --accent-soft: #1e1b4b;
    --accent-text: #ffffff;
    --ok: #34d399;
    --ok-bg: #06281f;
    --ok-border: #065f46;
    --warn: #fbbf24;
    --warn-bg: #2a1f07;
    --warn-border: #78350f;
    --err: #f87171;
    --err-bg: #2d0f13;
    --err-border: #7f1d1d;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: var(--sans); font-size: 14px; line-height: 1.45; -webkit-font-smoothing: antialiased; }
.app { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.title-wrap { min-width: 0; flex: 1; }
h1 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -0.015em; color: var(--text); }
.subtitle { margin: 2px 0 0; font-size: 12.5px; color: var(--subtle); }
.badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--surface); color: var(--muted); white-space: nowrap; }
.badge.ok { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-border); }
.badge.warn { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-border); }
.badge.err { color: var(--err); background: var(--err-bg); border-color: var(--err-border); }
.badge.accent { color: var(--accent); background: var(--accent-soft); border-color: transparent; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px; display: flex; flex-direction: column; gap: 10px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
.park-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; display: flex; flex-direction: column; }
.park-img { width: 100%; height: 112px; object-fit: cover; background: var(--surface-2); display: block; }
.park-img-placeholder { width: 100%; height: 84px; background: linear-gradient(135deg, var(--accent-soft), var(--surface-2)); display: flex; align-items: center; justify-content: center; color: var(--accent); font-weight: 700; font-size: 13px; letter-spacing: 0.04em; text-transform: uppercase; }
.park-body { padding: 12px; display: flex; flex-direction: column; gap: 8px; flex: 1; }
.park-name { font-size: 14.5px; font-weight: 700; color: var(--text); margin: 0; }
.park-addr { font-size: 12px; color: var(--subtle); margin: 0; }
.pills { display: flex; flex-wrap: wrap; gap: 6px; }
.pill { font-size: 11px; font-weight: 500; padding: 2px 8px; border-radius: 999px; background: var(--surface-2); color: var(--muted); border: 1px solid var(--border); }
.btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
button { font-family: var(--sans); font-size: 12.5px; font-weight: 600; border-radius: 8px; padding: 7px 12px; cursor: pointer; border: 1px solid var(--border); background: var(--bg); color: var(--text); transition: background-color 0.14s, border-color 0.14s, transform 0.08s; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
button:hover:not(:disabled) { background: var(--surface-2); border-color: var(--subtle); }
button:active:not(:disabled) { transform: translateY(0.5px); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
button.danger { color: var(--err); border-color: var(--err-border); background: var(--bg); }
button.danger:hover:not(:disabled) { background: var(--err-bg); }
button.chip { padding: 5px 10px; font-size: 12px; border-radius: 999px; }
button.chip.active { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
.court-group { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.court-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.court-title { font-size: 13.5px; font-weight: 700; color: var(--text); }
.slots-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(136px, 1fr)); gap: 7px; }
.slot-btn { flex-direction: column; align-items: flex-start; padding: 8px 10px; gap: 2px; border-radius: 9px; text-align: left; }
.slot-btn.staged { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok); }
.slot-time { font-family: var(--mono); font-size: 12px; font-weight: 700; }
.slot-meta { font-size: 11px; color: var(--subtle); display: flex; justify-content: space-between; width: 100%; gap: 6px; }
.slot-btn.staged .slot-meta { color: var(--ok); }
.sticky-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; background: var(--accent-soft); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 14px; }
.mono { font-family: var(--mono); }
.kv { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0; }
.kv dt { font-size: 12px; color: var(--subtle); }
.kv dd { margin: 0; font-size: 12.5px; font-weight: 500; color: var(--text); text-align: right; overflow-wrap: anywhere; }
.lines { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.lines li { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; }
.line-main { min-width: 0; flex: 1; }
.line-title { font-size: 13px; font-weight: 600; color: var(--text); }
.line-sub { font-size: 11.5px; color: var(--subtle); }
.line-price { font-family: var(--mono); font-size: 13px; font-weight: 700; white-space: nowrap; }
.total-row { display: flex; align-items: baseline; justify-content: space-between; padding-top: 8px; border-top: 1px solid var(--border); }
.total-amount { font-family: var(--mono); font-size: 20px; font-weight: 700; color: var(--text); }
.pass-code { font-family: var(--mono); font-size: 22px; font-weight: 700; letter-spacing: 0.06em; padding: 10px 14px; border-radius: 10px; background: var(--ok-bg); border: 1px dashed var(--ok-border); color: var(--ok); text-align: center; }
.card-visual { background: linear-gradient(135deg, #0f172a, #1e293b); color: #f8fafc; border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.card-visual-top { display: flex; justify-content: space-between; align-items: center; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.85; }
.card-visual-num { font-family: var(--mono); font-size: 17px; letter-spacing: 0.14em; font-weight: 600; }
.notice { font-size: 12px; color: var(--muted); background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
.notice.err { color: var(--err); background: var(--err-bg); border-color: var(--err-border); }
.notice.ok { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-border); }
.empty { text-align: center; padding: 24px 12px; color: var(--subtle); font-size: 13px; }
.inline-panel { margin-top: 8px; border-top: 1px solid var(--border); padding-top: 10px; display: flex; flex-direction: column; gap: 8px; }
`;

const BRIDGE_JS = `
const PROTOCOL_VERSION = "2026-01-26";
let nextRpcId = 1;
const pendingRpc = new Map();
let lastToolInput = {};
let lastToolName = "";
let onPayloadHandler = () => {};
let onStatusHandler = () => {};

function postRpc(msg) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ jsonrpc: "2.0", ...msg }, "*");
  }
}

function sendRequest(method, params, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    const timer = setTimeout(() => {
      if (pendingRpc.delete(id)) reject(new Error("Host timed out waiting for " + method));
    }, timeoutMs);
    pendingRpc.set(id, { resolve, reject, timer });
    postRpc({ id, method, params });
  });
}

function parseToolResult(result) {
  if (!result || typeof result !== "object") return {};
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (block && block.type === "text" && typeof block.text === "string") {
      try {
        const parsed = JSON.parse(block.text);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {}
    }
  }
  return {};
}

async function callMcpTool(name, args) {
  const result = await sendRequest("tools/call", { name, arguments: args || {} });
  const parsed = parseToolResult(result);
  return { raw: result, data: parsed, isError: Boolean(result && result.isError) };
}

function safeHttpsUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return u.href;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return u.href;
    return null;
  } catch {
    return null;
  }
}

async function openExternalLink(rawUrl) {
  const safe = safeHttpsUrl(rawUrl);
  if (!safe) return false;
  try {
    await sendRequest("ui/open-link", { url: safe }, 10000);
    return true;
  } catch {
    try {
      window.open(safe, "_blank", "noopener,noreferrer");
      return true;
    } catch {
      return false;
    }
  }
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  if (ctx.theme === "dark" || ctx.theme === "light") {
    document.documentElement.dataset.theme = ctx.theme;
  }
}

function notifySize() {
  const root = document.getElementById("root");
  if (!root) return;
  const rect = root.getBoundingClientRect();
  postRpc({
    method: "ui/notifications/size-changed",
    params: { width: Math.ceil(rect.width), height: Math.ceil(rect.height) + 4 },
  });
}

function formatMoney(cents) {
  if (typeof cents !== "number" || !Number.isFinite(cents)) return "$0.00";
  return "$" + (cents / 100).toFixed(2);
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = String(v);
      else if (k === "text") node.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "disabled") node.disabled = Boolean(v);
      else node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === "string" || typeof child === "number") node.append(document.createTextNode(String(child)));
    else node.append(child);
  }
  return node;
}

function bootMcpApp(appName, onPayload, onStatus) {
  onPayloadHandler = onPayload;
  onStatusHandler = onStatus || (() => {});

  window.addEventListener("message", (event) => {
    if (window.parent && event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== "2.0") return;

    if (msg.id !== undefined && !msg.method) {
      const pending = pendingRpc.get(msg.id);
      if (!pending) return;
      pendingRpc.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message || "Host request failed"));
      else pending.resolve(msg.result);
      return;
    }

    if (msg.method === "ui/notifications/tool-input") {
      const params = msg.params || {};
      if (params.arguments && typeof params.arguments === "object") lastToolInput = params.arguments;
      if (typeof params.name === "string") lastToolName = params.name;
      return;
    }
    if (msg.method === "ui/notifications/tool-result") {
      const data = parseToolResult(msg.params || {});
      onPayloadHandler(data, Boolean(msg.params && msg.params.isError));
      notifySize();
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyHostContext(msg.params || {});
      return;
    }
    if (msg.method === "ui/notifications/tool-cancelled") {
      onStatusHandler("err", "Tool call was cancelled.");
      notifySize();
      return;
    }
    if (msg.id !== undefined && msg.method === "ping") {
      postRpc({ id: msg.id, result: {} });
      return;
    }
    if (msg.id !== undefined && msg.method === "ui/resource-teardown") {
      postRpc({ id: msg.id, result: {} });
      return;
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => notifySize());
    const root = document.getElementById("root");
    if (root) ro.observe(root);
  }

  sendRequest("ui/initialize", {
    appInfo: { name: appName, version: "0.2.0" },
    appCapabilities: {},
    protocolVersion: PROTOCOL_VERSION,
  }, 5000)
    .then((res) => {
      if (res && res.hostContext) applyHostContext(res.hostContext);
      postRpc({ method: "ui/notifications/initialized" });
      notifySize();
    })
    .catch(() => {
      notifySize();
    });
}
`;

function wrapAppHtml(title: string, appBodyJs: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:;" />
<title>${title}</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="app" id="root"><div class="empty">Waiting for rec-court-mcp tool data...</div></div>
<script>
(() => {
  "use strict";
${BRIDGE_JS}
${appBodyJs}
})();
</script>
</body>
</html>`;
}

const PARKS_APP_JS = `
let currentData = null;
let expandedVenueId = null;
let inlineSlotsByVenue = new Map();
let statusMsg = null;

function render() {
  const root = document.getElementById("root");
  root.replaceChildren();
  if (!currentData) {
    root.append(el("div", { class: "empty", text: "Run search_courts to browse live Rec.us parks and courts." }));
    return;
  }
  const venues = Array.isArray(currentData.venues) ? currentData.venues : [];
  const header = el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Rec.us Parks & Courts" }),
      el("p", { class: "subtitle", text: venues.length + " park" + (venues.length === 1 ? "" : "s") + " loaded" + (currentData.organization_slug ? " · " + currentData.organization_slug : "") }),
    ),
    currentData.day_pass
      ? el("span", { class: "badge accent", text: "Day Pass " + formatMoney(currentData.day_pass.price_cents) })
      : null,
  );
  root.append(header);

  if (statusMsg) {
    root.append(el("div", { class: "notice " + statusMsg.kind, text: statusMsg.text }));
  }

  if (venues.length === 0) {
    root.append(el("div", { class: "empty", text: "No parks matched that filter." }));
    return;
  }

  const grid = el("div", { class: "grid" });
  for (const v of venues) {
    const imgUrl = safeHttpsUrl(v.image_url);
    const media = imgUrl
      ? el("img", { class: "park-img", src: imgUrl, alt: v.venue_name || "Park" })
      : el("div", { class: "park-img-placeholder", text: (v.sports && v.sports[0]) || "Public Courts" });

    const sportsPills = el("div", { class: "pills" },
      ...(Array.isArray(v.sports) ? v.sports.map((s) => el("span", { class: "pill", text: s })) : []),
      el("span", { class: "pill", text: (v.reservable_courts_count ?? 0) + " reservable" }),
      ...(Array.isArray(v.walk_up_courts) && v.walk_up_courts.length > 0
        ? [el("span", { class: "pill", text: v.walk_up_courts.length + " walk-up" })]
        : []),
    );

    const dates = Array.isArray(v.published_dates) ? v.published_dates.slice(0, 4) : [];
    const dateRow = el("div", { class: "btn-row" });
    for (const d of dates) {
      dateRow.append(el("button", {
        class: "chip",
        text: d,
        onclick: async () => {
          statusMsg = { kind: "", text: "Loading live slots for " + v.venue_name + " on " + d + "..." };
          render();
          try {
            const res = await callMcpTool("check_availability", { location_id: v.location_id, date: d });
            if (res.isError || res.data.error) {
              statusMsg = { kind: "err", text: res.data.message || "Could not load availability." };
            } else {
              expandedVenueId = v.location_id;
              inlineSlotsByVenue.set(v.location_id, res.data);
              statusMsg = { kind: "ok", text: "Loaded " + ((res.data.slots || []).length) + " slots for " + v.venue_name + " (" + d + ")." };
            }
          } catch (err) {
            statusMsg = { kind: "err", text: err.message || "Failed to call check_availability." };
          }
          render();
        },
      }));
    }

    const body = el("div", { class: "park-body" },
      el("h2", { class: "park-name", text: v.venue_name || v.location_id }),
      el("p", { class: "park-addr", text: [v.address, v.city].filter(Boolean).join(", ") || "Address unavailable" }),
      sportsPills,
      dates.length > 0 ? dateRow : el("div", { class: "line-sub", text: "No published dates listed yet." }),
    );

    if (expandedVenueId === v.location_id && inlineSlotsByVenue.has(v.location_id)) {
      const avail = inlineSlotsByVenue.get(v.location_id);
      const slots = Array.isArray(avail.slots) ? avail.slots.slice(0, 6) : [];
      const panel = el("div", { class: "inline-panel" },
        el("div", { class: "line-sub", text: "Live slots on " + (avail.date || "") + " (" + (avail.slots ? avail.slots.length : 0) + " total)" }),
      );
      if (slots.length === 0) {
        panel.append(el("div", { class: "line-sub", text: "No open slots left on this date." }));
      } else {
        const list = el("div", { class: "pills" });
        for (const s of slots) {
          list.append(el("span", {
            class: "pill mono",
            text: (s.court_number || "Court") + " · " + s.start_time + " · " + formatMoney(s.price_cents),
          }));
        }
        panel.append(list);
      }
      body.append(panel);
    }

    grid.append(el("div", { class: "park-card" }, media, body));
  }
  root.append(grid);

  if (Array.isArray(currentData.add_ons) && currentData.add_ons.length > 0) {
    const addonsCard = el("div", { class: "card" },
      el("div", { class: "court-title", text: "Available Add-Ons" }),
      el("div", { class: "pills" },
        ...currentData.add_ons.map((a) => el("span", { class: "pill", text: a.title + " · " + formatMoney(a.unit_price_cents) })),
      ),
    );
    root.append(addonsCard);
  }
}

bootMcpApp("rec-court-parks", (data) => {
  currentData = data;
  statusMsg = null;
  render();
}, (kind, text) => {
  statusMsg = { kind, text };
  render();
});
`;

const AVAILABILITY_APP_JS = `
let avail = null;
let sessionId = "ui-" + Math.random().toString(36).slice(2, 8);
let stagedIds = new Set();
let stagedDueCents = 0;
let checkoutHandoff = null;
let statusMsg = null;
let busy = false;

function slotKey(s) {
  return [s.court_id, s.date, s.start_time, s.duration_minutes].join(":");
}

async function loadDate(date) {
  if (!avail || busy) return;
  busy = true;
  statusMsg = { kind: "", text: "Checking live Rec.us slots for " + date + "..." };
  render();
  try {
    const res = await callMcpTool("check_availability", { location_id: avail.location_id, date });
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Could not load availability." };
    } else {
      avail = res.data;
      statusMsg = null;
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Failed to refresh availability." };
  } finally {
    busy = false;
    render();
  }
}

async function stageSlot(slot) {
  if (busy) return;
  busy = true;
  statusMsg = { kind: "", text: "Staging " + slot.court_number + " (" + slot.start_time + ")..." };
  render();
  try {
    const res = await callMcpTool("add_court_slot", {
      session_id: sessionId,
      location_id: slot.location_id,
      court_id: slot.court_id,
      date: slot.date,
      start_time: slot.start_time,
      duration_minutes: slot.duration_minutes,
      ...(slot.court_sport_id ? { court_sport_id: slot.court_sport_id } : {}),
    });
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Could not stage slot (caller auth may be required)." };
    } else {
      stagedIds.add(slotKey(slot));
      stagedDueCents = res.data.due_now_cents ?? stagedDueCents;
      checkoutHandoff = null;
      statusMsg = { kind: "ok", text: "Staged " + slot.court_number + " at " + slot.start_time + " (" + formatMoney(slot.price_cents) + ")." };
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Failed to stage slot." };
  } finally {
    busy = false;
    render();
  }
}

async function runCheckout() {
  if (busy) return;
  busy = true;
  statusMsg = { kind: "", text: "Starting Lane AP2 checkout for session " + sessionId + "..." };
  render();
  try {
    const res = await callMcpTool("checkout_booking", { session_id: sessionId });
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Checkout failed." };
    } else {
      checkoutHandoff = res.data;
      statusMsg = res.data.status === "confirmed"
        ? { kind: "ok", text: "Booking confirmed: " + (res.data.confirmation_code || res.data.reservation_id) }
        : { kind: "", text: "Payment approval required on Lane. Complete checkout in your browser, then click Confirm." };
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Checkout call failed." };
  } finally {
    busy = false;
    render();
  }
}

function render() {
  const root = document.getElementById("root");
  root.replaceChildren();
  if (!avail) {
    root.append(el("div", { class: "empty", text: "Run check_availability to view live court time slots." }));
    return;
  }

  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: (avail.venue_name || "Court Availability") + " · " + (avail.date || "") }),
      el("p", { class: "subtitle", text: [avail.address, avail.city].filter(Boolean).join(", ") }),
    ),
    el("span", {
      class: "badge " + (avail.availability_verified ? "ok" : "warn"),
      text: avail.availability_verified ? "Live Rec.us availability" : "Published schedule",
    }),
  ));

  const dates = Array.isArray(avail.published_dates) ? avail.published_dates.slice(0, 7) : [];
  if (dates.length > 0) {
    const row = el("div", { class: "btn-row" });
    for (const d of dates) {
      row.append(el("button", {
        class: "chip" + (d === avail.date ? " active" : ""),
        text: d,
        disabled: busy,
        onclick: () => loadDate(d),
      }));
    }
    root.append(row);
  }

  if (statusMsg) {
    root.append(el("div", { class: "notice " + statusMsg.kind, text: statusMsg.text }));
  }

  if (checkoutHandoff && checkoutHandoff.status === "payment_required") {
    const hosted = (checkoutHandoff.supported_payment_methods || []).find((m) => m.method === "hosted_card");
    const payCard = el("div", { class: "card" },
      el("div", { class: "header" },
        el("h1", { text: "Complete Payment on Lane" }),
        el("span", { class: "badge accent mono", text: formatMoney(checkoutHandoff.maximum_total_cents) }),
      ),
      el("div", { class: "line-sub mono", text: "Checkout " + (checkoutHandoff.checkout_id || "") }),
      el("div", { class: "btn-row" },
        hosted && hosted.approval_url
          ? el("button", { class: "primary", text: "Open Lane Checkout", onclick: () => openExternalLink(hosted.approval_url) })
          : null,
        el("button", { text: "I've Paid — Confirm Booking", disabled: busy, onclick: () => runCheckout() }),
      ),
    );
    root.append(payCard);
  } else if (checkoutHandoff && checkoutHandoff.status === "confirmed") {
    root.append(el("div", { class: "card" },
      el("div", { class: "pass-code", text: checkoutHandoff.confirmation_code || "CONFIRMED" }),
      el("div", { class: "line-sub", text: "Fulfillment mode: " + (checkoutHandoff.fulfillment_mode || "confirmed") }),
    ));
  }

  const slots = Array.isArray(avail.slots) ? avail.slots : [];
  if (slots.length === 0) {
    root.append(el("div", { class: "empty", text: "No bookable slots available for this date." }));
  } else {
    const byCourt = new Map();
    for (const s of slots) {
      const k = s.court_number || s.court_id || "Court";
      if (!byCourt.has(k)) byCourt.set(k, []);
      byCourt.get(k).push(s);
    }
    for (const [courtName, courtSlots] of byCourt.entries()) {
      const sport = courtSlots[0] && courtSlots[0].sport ? courtSlots[0].sport : "";
      const slotsGrid = el("div", { class: "slots-grid" });
      for (const s of courtSlots) {
        const isStaged = stagedIds.has(slotKey(s));
        slotsGrid.append(el("button", {
          class: "slot-btn" + (isStaged ? " staged" : ""),
          disabled: busy,
          onclick: () => stageSlot(s),
        },
          el("span", { class: "slot-time", text: s.start_time + "–" + s.end_time }),
          el("span", { class: "slot-meta" },
            el("span", { text: (s.duration_minutes || 60) + "m" + (isStaged ? " · Staged" : "") }),
            el("span", { class: "mono", text: formatMoney(s.price_cents) }),
          ),
        ));
      }
      root.append(el("div", { class: "court-group" },
        el("div", { class: "court-head" },
          el("span", { class: "court-title", text: courtName }),
          sport ? el("span", { class: "pill", text: sport }) : null,
        ),
        slotsGrid,
      ));
    }
  }

  if (stagedIds.size > 0) {
    root.append(el("div", { class: "sticky-bar" },
      el("div", null,
        el("div", { class: "court-title", text: stagedIds.size + " slot" + (stagedIds.size === 1 ? "" : "s") + " staged · " + formatMoney(stagedDueCents) }),
        el("div", { class: "line-sub mono", text: "session: " + sessionId }),
      ),
      el("button", { class: "primary", text: "Pay & Book with Lane", disabled: busy, onclick: () => runCheckout() }),
    ));
  }
}

bootMcpApp("rec-court-availability", (data) => {
  avail = data;
  statusMsg = null;
  render();
}, (kind, text) => {
  statusMsg = { kind, text };
  render();
});
`;

const BOOKING_APP_JS = `
let payload = null;
let statusMsg = null;
let busy = false;
let openedCheckout = false;

function retryToolName() {
  if (lastToolName) return lastToolName;
  if (payload && payload.tool) return payload.tool;
  if (lastToolInput && lastToolInput.session_id) return "checkout_booking";
  return "buy_day_pass";
}

async function retryCheckout() {
  if (busy) return;
  const tool = retryToolName();
  const args = Object.keys(lastToolInput).length > 0
    ? lastToolInput
    : payload && payload.session_id
      ? { session_id: payload.session_id }
      : {};
  busy = true;
  statusMsg = { kind: "", text: "Verifying payment approval via " + tool + "..." };
  render();
  try {
    const res = await callMcpTool(tool, args);
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Payment is not completed yet." };
    } else {
      payload = res.data;
      if (res.data.status === "payment_required") {
        statusMsg = { kind: "warn", text: "Still awaiting payment approval on Lane." };
      } else {
        statusMsg = { kind: "ok", text: "Payment verified and fulfilled." };
      }
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Retry call failed." };
  } finally {
    busy = false;
    render();
  }
}

async function cancelRes(reservationId) {
  if (busy || !reservationId) return;
  busy = true;
  statusMsg = { kind: "", text: "Cancelling reservation and refunding via Lane..." };
  render();
  try {
    const res = await callMcpTool("cancel_reservation", { reservation_id: reservationId, reason: "Cancelled from MCP App" });
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Could not cancel reservation." };
    } else {
      payload = res.data;
      statusMsg = { kind: "ok", text: "Reservation cancelled and refunded." };
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Cancellation failed." };
  } finally {
    busy = false;
    render();
  }
}

function renderPaymentRequired(root, data) {
  const hosted = (data.supported_payment_methods || []).find((m) => m.method === "hosted_card");
  const wallet = (data.supported_payment_methods || []).find((m) => m.method === "wallet");
  const approvalUrl = hosted && hosted.approval_url ? safeHttpsUrl(hosted.approval_url) : null;
  const items = Array.isArray(data.line_items) ? data.line_items : [];

  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Payment Approval Required" }),
      el("p", { class: "subtitle", text: "Lane AP2 checkout · opens securely in your browser" }),
    ),
    el("span", { class: "badge warn", text: "Awaiting Payment" }),
  ));

  const list = el("ul", { class: "lines" });
  for (const li of items) {
    const cents = li.price && typeof li.price.amount_cents === "number" ? li.price.amount_cents : undefined;
    list.append(el("li", null,
      el("div", { class: "line-main" },
        el("div", { class: "line-title", text: li.title || li.id || "Item" }),
        el("div", { class: "line-sub", text: "Qty " + (li.quantity ?? 1) + (li.id ? " · " + li.id : "") }),
      ),
      el("div", { class: "line-price", text: cents !== undefined ? formatMoney(cents) : "" }),
    ));
  }

  const card = el("div", { class: "card" },
    items.length > 0 ? list : null,
    el("div", { class: "total-row" },
      el("span", { class: "subtitle", text: "Maximum authorized total" }),
      el("span", { class: "total-amount", text: formatMoney(data.maximum_total_cents) }),
    ),
    el("dl", { class: "kv" },
      el("dt", { text: "Checkout ID" }),
      el("dd", { class: "mono", text: data.checkout_id || "—" }),
      data.tool ? el("dt", { text: "Tool" }) : null,
      data.tool ? el("dd", { class: "mono", text: data.tool }) : null,
      wallet ? el("dt", { text: "Wallet option" }) : null,
      wallet ? el("dd", { text: wallet.name || "Lane Wallet" }) : null,
    ),
  );

  const actions = el("div", { class: "btn-row" });
  if (approvalUrl) {
    actions.append(el("button", {
      class: "primary",
      text: "Pay on Lane Checkout ↗",
      onclick: async () => {
        openedCheckout = true;
        await openExternalLink(approvalUrl);
        statusMsg = { kind: "", text: "Finish card checkout in the opened tab, then click 'Confirm after Payment' below." };
        render();
      },
    }));
    actions.append(el("button", {
      text: "Copy Checkout URL",
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(approvalUrl);
          statusMsg = { kind: "ok", text: "Copied Lane checkout URL to clipboard." };
        } catch {
          statusMsg = { kind: "", text: approvalUrl };
        }
        render();
      },
    }));
  }
  actions.append(el("button", {
    class: openedCheckout ? "primary" : "",
    text: "Confirm after Payment",
    disabled: busy,
    onclick: () => retryCheckout(),
  }));

  card.append(actions);
  card.append(el("div", {
    class: "line-sub",
    text: "Lane's hosted card form enforces frame-ancestors 'none' for PCI security and opens in a top-level browser tab.",
  }));
  root.append(card);
}

function renderIssuedPass(root, data) {
  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Day Pass Issued" }),
      el("p", { class: "subtitle", text: [data.venue_name, data.date].filter(Boolean).join(" · ") }),
    ),
    el("span", { class: "badge ok", text: "Paid & Issued" }),
  ));
  root.append(el("div", { class: "card" },
    el("div", { class: "pass-code", text: data.pass_code || "ISSUED" }),
    el("dl", { class: "kv" },
      el("dt", { text: "Park" }), el("dd", { text: data.venue_name || "—" }),
      el("dt", { text: "Address" }), el("dd", { text: data.address || "—" }),
      el("dt", { text: "Date" }), el("dd", { class: "mono", text: data.date || "—" }),
      data.player_name ? el("dt", { text: "Player" }) : null,
      data.player_name ? el("dd", { text: data.player_name }) : null,
      data.buyer_email ? el("dt", { text: "Receipt email" }) : null,
      data.buyer_email ? el("dd", { text: data.buyer_email }) : null,
      el("dt", { text: "Total paid" }), el("dd", { class: "mono", text: formatMoney(data.price_cents) }),
      el("dt", { text: "Checkout ID" }), el("dd", { class: "mono", text: data.checkout_id || "—" }),
    ),
  ));
}

function renderReservation(root, data) {
  const cancelled = data.status === "cancelled";
  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: cancelled ? "Reservation Cancelled" : "Court Reservation Confirmed" }),
      el("p", { class: "subtitle", text: "Fulfillment: " + (data.fulfillment_mode || "standard") }),
    ),
    el("span", { class: "badge " + (cancelled ? "err" : "ok"), text: cancelled ? "Refunded" : "Confirmed" }),
  ));

  const card = el("div", { class: "card" },
    el("div", { class: "pass-code", text: data.confirmation_code || data.reservation_id || "CONFIRMED" }),
  );
  const slots = Array.isArray(data.slots) ? data.slots : [];
  if (slots.length > 0) {
    const list = el("ul", { class: "lines" });
    for (const s of slots) {
      list.append(el("li", null,
        el("div", { class: "line-main" },
          el("div", { class: "line-title", text: (s.venue_name || "Park") + " · " + (s.court_number || "Court") }),
          el("div", { class: "line-sub mono", text: s.date + " · " + s.start_time + "–" + s.end_time + (s.sport ? " · " + s.sport : "") }),
        ),
        el("div", { class: "line-price", text: formatMoney(s.price_cents) }),
      ));
    }
    card.append(list);
  }
  card.append(el("dl", { class: "kv" },
    el("dt", { text: "Reservation ID" }), el("dd", { class: "mono", text: data.reservation_id || "—" }),
    el("dt", { text: "Checkout ID" }), el("dd", { class: "mono", text: data.checkout_id || "—" }),
    data.rec_order_id ? el("dt", { text: "Rec.us Order" }) : null,
    data.rec_order_id ? el("dd", { class: "mono", text: data.rec_order_id }) : null,
    el("dt", { text: cancelled ? "Refunded" : "Total paid" }),
    el("dd", { class: "mono", text: formatMoney(cancelled ? (data.refunded_cents ?? data.total_cents) : data.total_cents) }),
  ));
  if (!cancelled && data.reservation_id) {
    card.append(el("div", { class: "btn-row" },
      el("button", { class: "danger", text: "Cancel & Refund", disabled: busy, onclick: () => cancelRes(data.reservation_id) }),
    ));
  }
  root.append(card);
}

function renderSession(root, data) {
  const items = Array.isArray(data.line_items) ? data.line_items : [];
  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Booking Session" }),
      el("p", { class: "subtitle mono", text: data.session_id || "" }),
    ),
    el("span", { class: "badge accent", text: data.status || "open" }),
  ));
  const card = el("div", { class: "card" });
  if (items.length > 0) {
    const list = el("ul", { class: "lines" });
    for (const item of items) {
      list.append(el("li", null,
        el("div", { class: "line-main" },
          el("div", { class: "line-title", text: item.title || item.id }),
          el("div", { class: "line-sub mono", text: "Qty " + (item.quantity ?? 1) + " · " + item.id }),
        ),
        el("div", { class: "line-price", text: formatMoney(item.due_now_cents) }),
      ));
    }
    card.append(list);
  } else if (data.staged_line_item_id) {
    card.append(el("dl", { class: "kv" },
      el("dt", { text: "Staged item" }), el("dd", { class: "mono", text: data.staged_line_item_id }),
      data.venue_name ? el("dt", { text: "Park" }) : null,
      data.venue_name ? el("dd", { text: data.venue_name + (data.court_number ? " · " + data.court_number : "") }) : null,
      data.date ? el("dt", { text: "Slot" }) : null,
      data.date ? el("dd", { class: "mono", text: data.date + " " + (data.start_time || "") + "–" + (data.end_time || "") }) : null,
    ));
  } else {
    card.append(el("div", { class: "empty", text: "Session has no staged items." }));
  }
  card.append(el("div", { class: "total-row" },
    el("span", { class: "subtitle", text: "Due now" }),
    el("span", { class: "total-amount", text: formatMoney(data.due_now_cents) }),
  ));
  if (data.session_id && (data.due_now_cents ?? 0) > 0) {
    card.append(el("div", { class: "btn-row" },
      el("button", {
        class: "primary",
        text: "Checkout with Lane",
        disabled: busy,
        onclick: async () => {
          lastToolName = "checkout_booking";
          lastToolInput = { session_id: data.session_id };
          await retryCheckout();
        },
      }),
    ));
  }
  root.append(card);
}

function renderReservationList(root, data) {
  const reservations = Array.isArray(data.reservations) ? data.reservations : [];
  const upstream = Array.isArray(data.upstream_rec_bookings) ? data.upstream_rec_bookings : [];
  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Your Court Reservations" }),
      el("p", { class: "subtitle", text: reservations.length + " Lane bookings · " + upstream.length + " upstream Rec.us bookings" }),
    ),
  ));
  if (reservations.length === 0 && upstream.length === 0) {
    root.append(el("div", { class: "empty", text: "No reservations found yet." }));
    return;
  }
  for (const r of reservations) {
    const firstSlot = (r.slots || [])[0];
    root.append(el("div", { class: "card" },
      el("div", { class: "header" },
        el("div", { class: "court-title", text: (r.confirmation_code || r.reservation_id) + (firstSlot ? " · " + firstSlot.venue_name : "") }),
        el("span", { class: "badge " + (r.status === "cancelled" ? "err" : "ok"), text: r.status || "confirmed" }),
      ),
      firstSlot ? el("div", { class: "line-sub mono", text: firstSlot.court_number + " · " + firstSlot.date + " " + firstSlot.start_time + "–" + firstSlot.end_time }) : null,
      el("div", { class: "total-row" },
        el("span", { class: "line-sub mono", text: r.checkout_id || "" }),
        el("span", { class: "line-price", text: formatMoney(r.total_cents) }),
      ),
    ));
  }
  if (upstream.length > 0) {
    const list = el("ul", { class: "lines" });
    for (const b of upstream) {
      list.append(el("li", null,
        el("div", { class: "line-main" },
          el("div", { class: "line-title", text: (b.venue_name || "Rec.us") + " · " + (b.court_number || "") }),
          el("div", { class: "line-sub mono", text: (b.date || "") + " " + (b.start_time || "") + "–" + (b.end_time || "") }),
        ),
        el("span", { class: "badge", text: b.status || "upcoming" }),
      ));
    }
    root.append(el("div", { class: "card" }, el("div", { class: "court-title", text: "Upcoming on Rec.us" }), list));
  }
}

function render() {
  const root = document.getElementById("root");
  root.replaceChildren();
  if (!payload) {
    root.append(el("div", { class: "empty", text: "Waiting for booking or payment data..." }));
    return;
  }
  if (statusMsg) {
    root.append(el("div", { class: "notice " + statusMsg.kind, text: statusMsg.text }));
  }
  if (payload.status === "payment_required") renderPaymentRequired(root, payload);
  else if (payload.status === "issued") renderIssuedPass(root, payload);
  else if (payload.reservation_id) renderReservation(root, payload);
  else if (Array.isArray(payload.reservations)) renderReservationList(root, payload);
  else renderSession(root, payload);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && openedCheckout && payload && payload.status === "payment_required") {
    statusMsg = { kind: "", text: "Returned from Lane checkout. Click 'Confirm after Payment' to complete fulfillment." };
    render();
  }
});

bootMcpApp("rec-court-booking", (data) => {
  payload = data;
  statusMsg = null;
  render();
}, (kind, text) => {
  statusMsg = { kind, text };
  render();
});
`;

const ACCOUNT_APP_JS = `
let acct = null;
let statusMsg = null;
let busy = false;

async function refreshStatus() {
  if (busy) return;
  busy = true;
  statusMsg = { kind: "", text: "Refreshing Rec.us account status..." };
  render();
  try {
    const res = await callMcpTool("rec_account_status", {});
    if (res.isError || res.data.error) {
      statusMsg = { kind: "err", text: res.data.message || "Could not refresh status." };
    } else {
      acct = res.data;
      statusMsg = { kind: "ok", text: "Refreshed live Rec.us account readiness." };
    }
  } catch (err) {
    statusMsg = { kind: "err", text: err.message || "Refresh failed." };
  } finally {
    busy = false;
    render();
  }
}

function render() {
  const root = document.getElementById("root");
  root.replaceChildren();
  if (!acct) {
    root.append(el("div", { class: "empty", text: "Run rec_account_status to inspect live Rec.us session and saved cards." }));
    return;
  }

  root.append(el("div", { class: "header" },
    el("div", { class: "title-wrap" },
      el("h1", { text: "Rec.us Account & Card Readiness" }),
      el("p", { class: "subtitle", text: acct.email || "Not signed in" }),
    ),
    el("span", { class: "badge " + (acct.authenticated ? "ok" : "err"), text: acct.authenticated ? "Connected · " + (acct.session_source || "live") : "Disconnected" }),
  ));

  if (statusMsg) {
    root.append(el("div", { class: "notice " + statusMsg.kind, text: statusMsg.text }));
  }

  const methods = Array.isArray(acct.saved_payment_methods) ? acct.saved_payment_methods : [];
  for (const pm of methods) {
    const exp = pm.exp_month && pm.exp_year ? String(pm.exp_month).padStart(2, "0") + "/" + String(pm.exp_year).slice(-2) : "";
    root.append(el("div", { class: "card-visual" },
      el("div", { class: "card-visual-top" },
        el("span", { text: (pm.brand || pm.type || "CARD").toUpperCase() }),
        el("span", { text: pm.is_default ? "Default Card" : "Saved Card" }),
      ),
      el("div", { class: "card-visual-num", text: "•••• •••• •••• " + (pm.last4 || "••••") }),
      el("div", { class: "card-visual-top" },
        el("span", { text: acct.email || "" }),
        el("span", { text: exp ? "EXP " + exp : "" }),
      ),
    ));
  }

  const card = el("div", { class: "card" },
    el("dl", { class: "kv" },
      el("dt", { text: "Session source" }), el("dd", { class: "mono", text: acct.session_source || "none" }),
      el("dt", { text: "Rec.us User ID" }), el("dd", { class: "mono", text: acct.rec_user_id || "—" }),
      el("dt", { text: "Card on file" }), el("dd", { text: acct.has_card_on_file ? "Ready (" + methods.length + " saved)" : "None saved" }),
      el("dt", { text: "SMS verification" }), el("dd", { text: acct.sms_verified_recently === true ? "Fresh" : acct.sms_verified_recently === false ? "Needed before hold" : "Unknown" }),
      el("dt", { text: "Booking mode" }), el("dd", { text: acct.commit_mode ? "Live commit enabled" : "Safe rehearsal (REC_COMMIT_BOOKING=false)" }),
    ),
    acct.message ? el("div", { class: "notice", text: acct.message }) : null,
    el("div", { class: "btn-row" },
      el("button", { class: "primary", text: "Refresh Status", disabled: busy, onclick: () => refreshStatus() }),
      acct.add_card_url
        ? el("button", { text: "Manage Card on Rec.us ↗", onclick: () => openExternalLink(acct.add_card_url) })
        : null,
    ),
  );
  root.append(card);
}

bootMcpApp("rec-court-account", (data) => {
  acct = data;
  statusMsg = null;
  render();
}, (kind, text) => {
  statusMsg = { kind, text };
  render();
});
`;

function buildResource(input: {
  readonly id: RecCourtUiResource['id'];
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly html: string;
}): RecCourtUiResource {
  const digest = createHash('sha256').update(input.html, 'utf8').digest('hex').slice(0, 12);
  return {
    ...input,
    uri: `ui://rec-court/${input.id}-${digest}.html`,
    csp: {
      resourceDomains: IMAGE_RESOURCE_DOMAINS,
    },
  };
}

/** Content-hashed MCP Apps UI resources served by `rec-court-mcp`. */
export const REC_COURT_UI_RESOURCES: Readonly<Record<RecCourtUiResource['id'], RecCourtUiResource>> = Object.freeze({
  parks: buildResource({
    id: 'parks',
    name: 'rec_court_parks_ui',
    title: 'Rec.us Parks & Courts Explorer',
    description: 'Interactive park cards with sports, walk-up counts, and one-click live slot preview.',
    html: wrapAppHtml('Rec.us Parks & Courts', PARKS_APP_JS),
  }),
  availability: buildResource({
    id: 'availability',
    name: 'rec_court_availability_ui',
    title: 'Court Availability & Slot Grid',
    description: 'Interactive court schedule grouped by court with one-click staging and Lane checkout.',
    html: wrapAppHtml('Court Availability', AVAILABILITY_APP_JS),
  }),
  booking: buildResource({
    id: 'booking',
    name: 'rec_court_booking_ui',
    title: 'Booking Cart, Lane Payment & Receipt',
    description: 'Displays staged court bookings, Lane AP2 hosted checkout launch, confirmed receipts, and refunds.',
    html: wrapAppHtml('Court Booking & Lane Checkout', BOOKING_APP_JS),
  }),
  account: buildResource({
    id: 'account',
    name: 'rec_court_account_ui',
    title: 'Rec.us Account & Card Readiness',
    description: 'Displays live Rec.us session status, masked saved payment cards, SMS freshness, and booking mode.',
    html: wrapAppHtml('Rec.us Account Readiness', ACCOUNT_APP_JS),
  }),
});

/** Builds standard SEP-1865 (`_meta.ui.resourceUri`) and legacy (`_meta["ui/resourceUri"]`) tool metadata. */
export function toolUiMeta(id: RecCourtUiResource['id']): Record<string, unknown> {
  const uri = REC_COURT_UI_RESOURCES[id].uri;
  return {
    ui: {resourceUri: uri},
    'ui/resourceUri': uri,
  };
}
