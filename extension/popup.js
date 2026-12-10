// Popup: password unlock, a power toggle for automatic capture, a manual
// "capture this file now" button, a Lock action, and an editable server URL.
const DEFAULT_API_BASE = "https://page-copier-sink-zythos-projects.vercel.app";
const $ = (id) => document.getElementById(id);
const esc = (s) => (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function getApiBase() {
  const { apiBase } = await chrome.storage.local.get("apiBase");
  return (apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function showGate() {
  $("gate").hidden = false;
  $("main").hidden = true;
  $("pw").focus();
}
function showMain(on) {
  $("gate").hidden = true;
  $("main").hidden = false;
  setPower(on);
}
function setPower(on) {
  $("power").classList.toggle("on", on);
  $("state").classList.toggle("on", on);
  $("state").textContent = on ? "auto-capture on" : "auto-capture off";
}
function setLast(text, ok) {
  const el = $("last");
  el.textContent = text;
  el.className = "line" + (ok === true ? " ok" : ok === false ? " err" : "");
}

async function unlock() {
  const pw = $("pw").value;
  if (!pw) { $("gerr").textContent = "Enter the password."; return; }
  $("gerr").textContent = "";
  $("unlock").disabled = true;
  try {
    const base = await getApiBase();
    const r = await fetch(`${base}/api/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pw }),
    });
    if (!r.ok) { $("gerr").textContent = "Wrong password"; $("unlock").disabled = false; return; }
    const { token } = await r.json();
    await chrome.storage.local.set({ token, enabled: true });
    showMain(true);
    detectFile(); showLast(); showShortcut();
  } catch {
    $("gerr").textContent = "Network error";
    $("unlock").disabled = false;
  }
}

async function onPowerClick() {
  const next = !$("power").classList.contains("on");
  setPower(next);
  await chrome.storage.local.set({ enabled: next });
}

async function captureNow() {
  let tab;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { setLast("No active tab", false); return; }
  if (!tab || !tab.id) { setLast("No active tab", false); return; }
  setLast("Capturing…", null);
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "capture-now" });
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["sites.js", "content.js"] });
      await chrome.tabs.sendMessage(tab.id, { type: "capture-now" });
    } catch {
      setLast("Can't capture this page", false);
      return;
    }
  }
  // Background writes the real result after ingest; reflect it while the popup is open.
  setTimeout(showLast, 1300);
}

async function lock() {
  await chrome.storage.local.remove("token");
  $("pw").value = "";
  showGate();
}

function hostLabel(host) {
  if (/github/.test(host)) return "GitHub";
  if (/gitlab/.test(host)) return "GitLab";
  if (/bitbucket/.test(host)) return "Bitbucket";
  if (/(gitea|forgejo|codeberg)/.test(host)) return "Gitea";
  return host;
}

async function detectFile() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const rec = tab && tab.url ? Sites.match(tab.url) : null;
    if (rec) $("detected").innerHTML = `${esc(hostLabel(rec.host))} file: <b>${esc(rec.file_name)}</b>`;
    else $("detected").textContent = "No recognised code file here — will capture page";
  } catch { $("detected").textContent = ""; }
}

async function showLast() {
  try {
    const { lastResult } = await chrome.storage.session.get("lastResult");
    if (lastResult && lastResult.text) setLast(lastResult.text, lastResult.ok);
  } catch { /* ignore */ }
}

async function showShortcut() {
  try {
    const cmds = await chrome.commands.getAll();
    const c = cmds.find((x) => x.name === "capture-current-file");
    $("shortcut").textContent = c && c.shortcut ? c.shortcut : "set one in chrome://extensions/shortcuts";
  } catch { /* ignore */ }
}

$("unlock").addEventListener("click", unlock);
$("pw").addEventListener("keydown", (e) => { if (e.key === "Enter") unlock(); });
$("power").addEventListener("click", onPowerClick);
$("captureNow").addEventListener("click", captureNow);
$("lock").addEventListener("click", lock);
$("settingsToggle").addEventListener("click", async () => {
  const s = $("settings");
  const show = !s.classList.contains("show");
  s.classList.toggle("show", show);
  $("settingsToggle").setAttribute("aria-expanded", String(show));
  if (show) $("apiBase").value = await getApiBase();
});
$("saveApi").addEventListener("click", async () => {
  const v = $("apiBase").value.trim().replace(/\/+$/, "");
  if (!v) return;
  await chrome.storage.local.set({ apiBase: v });
  setLast("Server URL saved", true);
});

(async () => {
  const { token, enabled } = await chrome.storage.local.get(["token", "enabled"]);
  if (token) { showMain(enabled !== false); detectFile(); showLast(); showShortcut(); }
  else showGate();
})();
