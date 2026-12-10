// Service worker. Receives captures from the content script / popup and forwards
// them to the ingest endpoint. Doing the network call here (not in the page)
// avoids the page's Content-Security-Policy blocking the fetch, and lets us fetch
// raw file URLs cross-origin under the extension's host permissions.
//
// The endpoint is read from storage (apiBase) so redeploying to a new URL no
// longer means editing this file. Results are surfaced on the toolbar badge and
// stashed in session storage for the popup to show.

const DEFAULT_API_BASE = "https://page-copier-sink-zythos-projects.vercel.app";

async function getApiBase() {
  try {
    const { apiBase } = await chrome.storage.local.get("apiBase");
    return (apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  } catch {
    return DEFAULT_API_BASE;
  }
}

async function badge(kind) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color: kind === "ok" ? "#1f7a3d" : "#b4231f" });
    await chrome.action.setBadgeText({ text: kind === "ok" ? "✓" : "!" });
    if (kind === "ok") setTimeout(() => chrome.action.setBadgeText({ text: "" }).catch(() => {}), 2500);
  } catch { /* action may be unavailable briefly during SW spin-up */ }
}

async function setLast(text, ok) {
  try { await chrome.storage.session.set({ lastResult: { text, ok, at: Date.now() } }); } catch {}
}

// Forward a capture object to /api/ingest. Does NOT gate on the `enabled` toggle:
// that is the content script's job (it only auto-sends when enabled, and bypasses
// it for a manual capture). Here we only require a token.
async function ingest(payload) {
  const { token } = await chrome.storage.local.get(["token"]);
  if (!token) { await badge("err"); await setLast("Locked - unlock first", false); return { ok: false, error: "locked" }; }
  if (!payload || !payload.content) return { ok: false, error: "empty" };

  const base = await getApiBase();
  try {
    const res = await fetch(`${base}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-app-token": token },
      body: JSON.stringify(payload),
    });
    const ok = res.ok;
    await badge(ok ? "ok" : "err");
    await setLast(ok ? `Saved ${payload.kind}` : `Ingest error ${res.status}`, ok);
    return { ok, status: res.status };
  } catch (e) {
    await badge("err");
    await setLast("Network error", false);
    return { ok: false, error: String(e) };
  }
}

// Fetch a whole raw file cross-origin, then ingest it. `credentials: include`
// lets cookie-authenticated self-hosted instances serve private files; token-gated
// hosts (e.g. private GitHub) will 401/404 and we tell the content script to fall
// back to scraping the rendered page.
async function grabFile(rawUrl, meta) {
  let r;
  try {
    r = await fetch(rawUrl, { credentials: "include", redirect: "follow" });
  } catch (e) {
    return { ok: false, fallback: true, error: String(e) };
  }
  if (!r.ok) return { ok: false, fallback: true, status: r.status };

  const ctype = (r.headers.get("content-type") || "").toLowerCase();
  if (/^(image|audio|video|application\/(octet-stream|pdf|zip))/.test(ctype)) {
    return { ok: false, fallback: true, status: 415 }; // binary - not a text file
  }
  const text = await r.text();
  if (!text) return { ok: false, fallback: true, status: 204 };

  return ingest({ kind: "file", content: text, ...(meta || {}) });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "capture") {
    ingest(msg.payload).then(sendResponse).catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === "grab-file") {
    grabFile(msg.rawUrl, msg.meta).then(sendResponse).catch((e) => sendResponse({ ok: false, fallback: true, error: String(e) }));
    return true;
  }
});

// Keyboard shortcut -> force a capture of whatever file/page is in the active tab.
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "capture-current-file") return;
  let tab;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { return; }
  if (!tab || !tab.id) return;
  if (tab.url && /^(chrome|edge|about|chrome-extension|devtools|view-source):/i.test(tab.url)) {
    await badge("err"); await setLast("Can't capture this page", false); return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "capture-now" });
  } catch {
    // Content script not injected on this tab yet - inject and retry once.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["sites.js", "content.js"] });
      await chrome.tabs.sendMessage(tab.id, { type: "capture-now" });
    } catch {
      await badge("err"); await setLast("Couldn't reach the page", false);
    }
  }
});
