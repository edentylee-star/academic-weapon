/*
 * StudySync - cross-device syncing of study data.
 *
 * Stores study data in "study-sync.json" at the root of the academic-weapon
 * GitHub repository, so progress and generated questions follow you to any
 * device that opens the site. Uses a GitHub personal access token that the
 * user pastes once per device (stored only in that browser's localStorage).
 *
 * Secrets (e.g. Gemini API keys) are NEVER synced - they stay local.
 *
 * Usage from a page:
 *   <script src="sync.js"></script>
 *   <script>
 *     StudySync.init({
 *       keys: ["racp_srs_progress", "racp_custom_mcqs"],
 *       onRemoteApplied: function () { loadState(); updateStats(); resetQueueAndRender(); }
 *     });
 *   </script>
 */
(function () {
  "use strict";

  const OWNER = "edentylee-star";
  const REPO = "academic-weapon";
  const FILE = "study-sync.json";
  const API_URL = "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + FILE;
  const TOKEN_KEY = "racp_sync_token";
  const LAST_SYNC_KEY = "racp_sync_last";
  const LOCAL_TS_KEY = "racp_sync_local_ts";

  let tracked = [];
  let onRemoteApplied = null;
  let initialized = false;
  let applyingRemote = false;
  let localTs = {};      // key -> ms timestamp of last local write
  let dirty = {};        // key -> true (needs pushing)
  let pushTimer = null;
  let busy = false;
  let pushing = false;
  let lastError = "";
  let ui = {};           // DOM refs

  // ---------- small helpers ----------
  function getToken() { return (localStorage.getItem(TOKEN_KEY) || "").trim(); }

  function utf8ToB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function b64ToUtf8(b64) {
    const bin = atob((b64 || "").replace(/\s/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function apiHeaders(withJson) {
    const h = { "Accept": "application/vnd.github+json" };
    if (withJson) h["Content-Type"] = "application/json";
    const t = getToken();
    if (t) h["Authorization"] = "Bearer " + t;
    return h;
  }

  function loadLocalTs() {
    try { localTs = JSON.parse(localStorage.getItem(LOCAL_TS_KEY) || "{}"); } catch (e) { localTs = {}; }
  }
  function saveLocalTs() {
    // LOCAL_TS_KEY is not tracked, so this cannot recurse
    origSetItem.call(localStorage, LOCAL_TS_KEY, JSON.stringify(localTs));
  }

  // ---------- remote I/O ----------
  async function fetchRemote() {
    const res = await fetch(API_URL, { headers: apiHeaders(false) });
    if (res.status === 404) return { missing: true, sha: null, sections: {} };
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || ("GitHub read failed (" + res.status + ")"));
    }
    const meta = await res.json();
    let sections = {};
    try { sections = (JSON.parse(b64ToUtf8(meta.content || "")) || {}).sections || {}; } catch (e) { sections = {}; }
    return { missing: false, sha: meta.sha || null, sections: sections };
  }

  async function pushDirty() {
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if (pushing) return;
    const keys = Object.keys(dirty);
    if (!keys.length) { updateUi(); return; }
    if (!getToken()) { updateUi(); return; } // stays dirty until a token is added
    pushing = true; updateUi();
    try {
      const remote = await fetchRemote();
      const sections = remote.sections || {};
      keys.forEach(k => {
        const raw = localStorage.getItem(k);
        if (raw == null) return;
        let data;
        try { data = JSON.parse(raw); } catch (e) { return; }
        const existing = sections[k];
        const ts = localTs[k] || Date.now();
        if (!existing || ts >= (existing.updatedAt || 0)) {
          sections[k] = { updatedAt: ts, data: data };
        }
      });
      const payload = JSON.stringify({ updatedAt: Date.now(), sections: sections });
      const body = { message: "Sync study data via StudySync", content: utf8ToB64(payload) };
      if (remote.sha) body.sha = remote.sha;
      const res = await fetch(API_URL, {
        method: "PUT",
        headers: apiHeaders(true),
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || ("GitHub write failed (" + res.status + ")"));
      }
      dirty = {};
      origSetItem.call(localStorage, LAST_SYNC_KEY, String(Date.now()));
      lastError = "";
    } catch (err) {
      lastError = err.message;
    }
    pushing = false;
    updateUi();
  }

  function schedulePush() {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(pushDirty, 2500);
  }

  // ---------- merge + pull ----------
  // Union-merge so nothing is lost in either direction:
  //  - objects (progress maps): remote-only ids added, local wins per-id conflicts
  //    (unless remote section is strictly newer, in which case remote wins conflicts)
  //  - arrays (custom/Gemini MCQs): remote items with unseen ids appended
  function mergeRemoteSection(k, remoteData, remoteNewer) {
    const localRaw = localStorage.getItem(k);
    let localData = null;
    try { localData = localRaw != null ? JSON.parse(localRaw) : null; } catch (e) { localData = null; }
    if (remoteData == null) return false;
    if (localData == null) {
      applyingRemote = true;
      try { origSetItem.call(localStorage, k, JSON.stringify(remoteData)); } finally { applyingRemote = false; }
      return true;
    }

    let merged = localData;
    let changed = false;

    if (Array.isArray(localData) && Array.isArray(remoteData)) {
      merged = localData.slice();
      const ids = new Set(localData.map(x => (x && x.id != null) ? x.id : null));
      remoteData.forEach(item => {
        const id = (item && item.id != null) ? item.id : null;
        if (id != null && ids.has(id)) return;
        merged.push(item);
        changed = true;
      });
    } else if (localData && remoteData && typeof localData === "object" && typeof remoteData === "object"
               && !Array.isArray(localData) && !Array.isArray(remoteData)) {
      merged = remoteNewer ? Object.assign({}, localData, remoteData) : Object.assign({}, remoteData, localData);
      changed = Object.keys(remoteData).some(id => !(id in (localData || {})));
    } else {
      return false; // incompatible shapes; keep local untouched
    }

    if (!changed) return false;
    applyingRemote = true;
    try { origSetItem.call(localStorage, k, JSON.stringify(merged)); } finally { applyingRemote = false; }
    return true;
  }

  async function pull() {
    const remote = await fetchRemote();
    if (remote.missing) {
      // First ever sync: no cloud file yet, so queue all existing local data for the first push
      tracked.forEach(k => { if (localStorage.getItem(k) != null) dirty[k] = true; });
      updateUi();
      return false;
    }
    let changed = false;
    tracked.forEach(k => {
      const sec = remote.sections[k];
      if (!sec || sec.data === undefined) return;
      const remoteTs = sec.updatedAt || 0;
      const localKnown = localTs[k] || 0;
      const merged = mergeRemoteSection(k, sec.data, remoteTs > localKnown);
      if (merged) {
        changed = true;
        dirty[k] = true; // push merged result back so other devices see it
      }
      if (remoteTs > localKnown) {
        localTs[k] = remoteTs;
        if (localKnown === 0) delete dirty[k]; // nothing local-newer to push for this key
      }
    });
    // local data with no remote counterpart yet -> queue for first push
    tracked.forEach(k => {
      if (localStorage.getItem(k) != null && !remote.sections[k] && !dirty[k]) dirty[k] = true;
    });
    saveLocalTs();
    if (changed && onRemoteApplied) onRemoteApplied();
    updateUi();
    return changed;
  }

  async function syncNow() {
    if (busy) return;
    busy = true; lastError = ""; updateUi();
    let hadPending = false;
    try {
      await pull();
      hadPending = Object.keys(dirty).length > 0;
      if (hadPending) await pushDirty();
    } catch (err) {
      lastError = err.message;
    }
    busy = false;
    updateUi();
    // Explicit feedback so the button never feels dead
    if (lastError) {
      alert("Sync failed: " + lastError + "\n\nCheck your GitHub token (fine-grained, Contents: Read & write on academic-weapon) and try again.");
    } else if (hadPending) {
      alert("Synced! Your progress and generated questions are now saved to GitHub and will follow you to other devices.");
    } else if (!getToken()) {
      alert("No GitHub token saved yet. Paste one above and click 'Save & sync'.");
    } else {
      alert("Already up to date - nothing new to sync.");
    }
  }

  // ---------- intercept localStorage writes on tracked keys ----------
  const origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, val) {
    origSetItem.call(this, key, val);
    if (this !== localStorage || applyingRemote || !tracked.includes(key)) return;
    const ts = Date.now();
    localTs[key] = ts;
    saveLocalTs();
    dirty[key] = true;
    schedulePush();
    updateUi();
  };

  // ---------- UI ----------
  function buildUi() {
    const btn = document.createElement("button");
    btn.id = "studysync-btn";
    btn.className = "btn-white no-print";
    btn.type = "button";
    btn.setAttribute("aria-label", "Cross-device sync");
    btn.style.cssText = "position:fixed;top:12px;right:14px;z-index:99998;display:flex;align-items:center;justify-content:center;" +
      "width:32px;height:32px;padding:0;border:1px solid #c4e3d0;border-radius:999px;background:#ffffff !important;" +
      "cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,0.12);";
    btn.innerHTML =
      '<svg data-ss="cloud" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="#9ca3af">' +
      '<path d="M6.5 19h11a4.5 4.5 0 0 0 .9-8.91A6 6 0 0 0 6.7 8.2 4 4 0 0 0 6.5 19Z"/>' +
      '</svg>';
    const cloud = btn.querySelector('[data-ss="cloud"]');
    btn.addEventListener("click", openModal);
    document.body.appendChild(btn);

    const backdrop = document.createElement("div");
    backdrop.style.cssText = "position:fixed;inset:0;z-index:99999;background:rgba(44,62,80,0.45);display:none;" +
      "align-items:center;justify-content:center;padding:16px;";
    backdrop.innerHTML =
      '<div style="background:#fff;border-radius:10px;max-width:440px;width:100%;padding:20px;' +
      'font:13px/1.5 Georgia,serif;color:#2c3e50;box-shadow:0 8px 30px rgba(0,0,0,0.25);">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
      '<strong style="font-size:15px;">Cross-device sync</strong>' +
      '<button data-ss="close" style="border:1px solid #c4e3d0;background:#eff8f2;border-radius:6px;cursor:pointer;padding:2px 8px;">&#10005;</button>' +
      '</div>' +
      '<p style="margin:0 0 10px;color:#5d6d7e;">Your MCQ progress and custom/Gemini questions are saved to a ' +
      '<code>study-sync.json</code> file in your GitHub repo, so they follow you to any device. ' +
      'Paste a GitHub token once per device (Settings &rarr; Developer settings &rarr; Fine-grained tokens, ' +
      'with <em>Contents: Read &amp; write</em> access to <code>academic-weapon</code>). ' +
      'Your Gemini API key is never synced.</p>' +
      '<p data-ss="status" style="margin:0 0 10px;font-weight:600;"></p>' +
      '<input data-ss="token" type="password" placeholder="GitHub token (github_pat_... or ghp_...)" ' +
      'style="width:100%;box-sizing:border-box;padding:8px;border:1px solid #c4e3d0;border-radius:6px;margin-bottom:10px;" />' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
      '<button data-ss="save" style="flex:1;padding:8px 10px;border:0;border-radius:6px;background:#FFDBC4;color:#2c3e50;font-weight:700;cursor:pointer;">Save &amp; sync</button>' +
      '<button data-ss="now" style="flex:1;padding:8px 10px;border:1px solid #c4e3d0;border-radius:6px;background:#eff8f2;color:#2c3e50;cursor:pointer;">Sync now</button>' +
      '<button data-ss="remove" style="padding:8px 10px;border:1px solid #c4e3d0;border-radius:6px;background:#fff;color:#b91c1c;cursor:pointer;">Remove token</button>' +
      '</div>' +
      '<hr style="border:0;border-top:1px solid #c4e3d0;margin:16px 0 12px;" />' +
      '<strong style="font-size:14px;display:block;margin-bottom:4px;">Gemini API Key</strong>' +
      '<p style="margin:0 0 8px;color:#5d6d7e;font-size:12px;">Stored locally in this browser only &mdash; never synced to GitHub.</p>' +
      '<input data-ss="gemini-key" type="password" placeholder="Gemini API Key (AIza...)" ' +
      'style="width:100%;box-sizing:border-box;padding:8px;border:1px solid #c4e3d0;border-radius:6px;margin-bottom:6px;" />' +
      '<p data-ss="gemini-status" style="margin:0 0 8px;font-size:12px;color:#3f7b5b;min-height:1em;"></p>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;">' +
      '<button data-ss="gemini-remove" style="padding:7px 10px;border:1px solid #c4e3d0;border-radius:6px;background:#fff;color:#b91c1c;cursor:pointer;">Remove key</button>' +
      '<button data-ss="gemini-save" style="padding:7px 14px;border:0;border-radius:6px;background:#FFDBC4;color:#2c3e50;font-weight:700;cursor:pointer;">Save key</button>' +
      '</div></div>';
    document.body.appendChild(backdrop);

    backdrop.addEventListener("click", e => { if (e.target === backdrop) closeModal(); });
    backdrop.querySelector('[data-ss="close"]').addEventListener("click", closeModal);
    backdrop.querySelector('[data-ss="save"]').addEventListener("click", () => {
      const t = backdrop.querySelector('[data-ss="token"]').value.trim();
      if (t) origSetItem.call(localStorage, TOKEN_KEY, t);
      syncNow();
    });
    backdrop.querySelector('[data-ss="now"]').addEventListener("click", syncNow);
    backdrop.querySelector('[data-ss="remove"]').addEventListener("click", () => {
      localStorage.removeItem(TOKEN_KEY);
      backdrop.querySelector('[data-ss="token"]').value = "";
      updateUi();
    });
    backdrop.querySelector('[data-ss="gemini-save"]').addEventListener("click", () => {
      const key = backdrop.querySelector('[data-ss="gemini-key"]').value.trim();
      const status = backdrop.querySelector('[data-ss="gemini-status"]');
      if (!key) {
        localStorage.removeItem("gemini_api_key");
        localStorage.removeItem("racp_gemini_api_key");
        status.textContent = "Key removed.";
      } else {
        origSetItem.call(localStorage, "gemini_api_key", key);
        localStorage.removeItem("racp_gemini_api_key");
        status.textContent = "Gemini API key saved locally.";
      }
    });
    backdrop.querySelector('[data-ss="gemini-remove"]').addEventListener("click", () => {
      localStorage.removeItem("gemini_api_key");
      localStorage.removeItem("racp_gemini_api_key");
      backdrop.querySelector('[data-ss="gemini-key"]').value = "";
      backdrop.querySelector('[data-ss="gemini-status"]').textContent = "Key removed.";
    });

    ui = { btn, cloud, backdrop };
  }

  function openModal() {
    if (!ui.backdrop) return;
    ui.backdrop.querySelector('[data-ss="token"]').value = getToken();
    const gKey = (localStorage.getItem("gemini_api_key") || localStorage.getItem("racp_gemini_api_key") || "").trim();
    const gInput = ui.backdrop.querySelector('[data-ss="gemini-key"]');
    const gStatus = ui.backdrop.querySelector('[data-ss="gemini-status"]');
    if (gInput) gInput.value = gKey;
    if (gStatus) gStatus.textContent = gKey ? "A key is currently saved." : "";
    ui.backdrop.style.display = "flex";
    updateUi();
  }
  function closeModal() {
    if (ui.backdrop) ui.backdrop.style.display = "none";
  }

  function updateUi() {
    if (!ui.cloud) return;
    let color = "#9ca3af";       // grey: no token
    let title = "Sync off - add a GitHub token to enable";
    if (lastError) { color = "#dc2626"; title = "Sync error: " + lastError; }
    else if (!getToken()) { color = "#9ca3af"; title = "Sync off - add a GitHub token to enable"; }
    else if (busy || pushing) { color = "#2563eb"; title = "Syncing..."; }
    else if (Object.keys(dirty).length) { color = "#f59e0b"; title = "Unsynced changes - will push automatically"; }
    else { color = "#16a34a"; title = "Synced"; }
    ui.cloud.setAttribute("fill", color);
    ui.btn.title = title;

    const statusEl = ui.backdrop ? ui.backdrop.querySelector('[data-ss="status"]') : null;
    if (statusEl) {
      const last = localStorage.getItem(LAST_SYNC_KEY);
      let txt = title;
      if (getToken() && !lastError && !Object.keys(dirty).length) {
        txt = "Synced" + (last ? " (last push " + new Date(Number(last)).toLocaleString() + ")" : "");
      }
      statusEl.textContent = txt;
      statusEl.style.color = color;
    }
  }

  // ---------- public API ----------
  window.StudySync = {
    init: function (options) {
      if (initialized) return;
      initialized = true;
      tracked = (options && options.keys) || [];
      onRemoteApplied = (options && options.onRemoteApplied) || null;
      if (!tracked.length) return;
      loadLocalTs();
      buildUi();
      updateUi();
      pull()
        .catch(err => { lastError = err.message; updateUi(); })
        .then(() => {
          if (getToken() && Object.keys(dirty).length) return pushDirty();
          updateUi();
        });
    },
    syncNow: syncNow
  };
})();