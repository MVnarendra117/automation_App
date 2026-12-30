/* ==========================================================================
   PAW Automation Studio — Exact Streamlit Visual Clone (Client JS)
   Preserves multi-user session isolation, concurrency queue, WebSocket logs,
   and working remote-safe Stop execution.
   ========================================================================== */

(() => {
  "use strict";

  const state = {
    isWindows: false,
    sessionTag: "",
    serverCapacity: { active: 0, queued: 0, max_concurrent: 2 },
    actionTypes: [],
    excelName: null,
    pendingFile: null,
    testCases: [],
    activeRun: null,
    lastRun: null,
    ws: null,
    pollTimer: null,
    autoScroll: true,
    showPassword: false,
    reviewSearch: "",
    reviewOnlyUnresolved: false,
    expandedReview: new Set(),
    expandedResults: new Set(),
    loadedGalleries: new Set(),
    logsExplorer: {
      files: [],
      selectedFile: "__current__",
      fileLines: [],
      fileSizeKb: 0,
      allDates: false,
      dateFilter: "",
      searchText: "",
      category: "ALL",
      fromTime: "",
      toTime: "",
      selectedTc: "",
      loaded: false,
    },
    history: {
      storage: null,
      runs: [],
      selectedRun: null,
      selectedTc: null,
      runDetail: null,
      tcDetail: null,
      allDates: true,
      dateFilter: "",
      search: "",
      tcSearch: "",
      runsPage: 1,
      tcsPage: 1,
      shotsPage: 1,
      shotsPageSize: 4,
      failuresOnly: false,
      fullPng: false,
      cleanupOpen: false,
      cleanupConfirmed: false,
    },
    runForm: {
      base_url: "",
      username: "",
      password: "",
      process_timeout_minutes: 200,
      browser_channel: "chromium",
      show_browser: false,
    },
  };

  const $ = (id) => document.getElementById(id);

  const FOLDER_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;
  const DOC_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`;
  const EYE_SVG = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;
  const EYE_OFF_SVG = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function badge(text, variant = "neutral", dot = false) {
    const dotHtml = dot ? '<span class="status-live-dot pulse"></span>' : "";
    return `<span class="badge-clean badge-${variant}">${dotHtml}${esc(text)}</span>`;
  }

  function helpIcon(text) {
    return `<span class="help-icon" title="${esc(text)}">?</span>`;
  }

  function imgUrl(rel, full = false, w = 760) {
    return `/api/files/image?path=${encodeURIComponent(rel)}&full=${full ? "true" : "false"}&w=${w}`;
  }

  function logClass(line) {
    if (line.includes("PASS") || line.includes("SUCCESS") || line.toLowerCase().includes("complete")) return "log-pass";
    if (line.includes("FAIL") || line.includes("Error") || line.toLowerCase().includes("exception")) return "log-fail";
    if (line.includes("STOP") || line.includes("Stop") || line.includes("Cancelled")) return "log-stop";
    if (line.includes("Step") || line.includes("Action") || line.includes("Navigate")) return "log-step";
    if (line.includes("Start") || line.includes("Ready") || line.includes("Suite") || line.includes("Queued")) return "log-info";
    return "log-dim";
  }

  async function api(url, options = {}) {
    const res = await fetch(url, { credentials: "same-origin", ...options });
    if (!res.ok) {
      let detail = `Request failed (${res.status})`;
      try {
        const body = await res.json();
        detail = body.detail || body.error || detail;
      } catch (_) {}
      throw new Error(detail);
    }
    return res.json();
  }

  function toast(msg, kind = "info") {
    const el = document.createElement("div");
    el.className = `alert alert-${kind}`;
    el.style.cssText =
      "position:fixed;bottom:20px;right:20px;z-index:10000;max-width:420px;box-shadow:0 12px 32px rgba(0,0,0,0.6);margin:0;";
    el.innerHTML = `<span>${esc(msg)}</span>`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function openLightbox(src) {
    $("lightbox-img").src = src;
    $("lightbox").classList.add("open");
  }

  function closeLightbox() {
    $("lightbox").classList.remove("open");
    $("lightbox-img").src = "";
  }

  // -------------------------------------------------------------------------
  // Header & Tabs
  // -------------------------------------------------------------------------

  function updateHeader() {
    const isLive = state.activeRun && ["queued", "running"].includes(state.activeRun.status);
    const dot = $("engine-dot");
    const text = $("engine-text");
    if (isLive) {
      dot.className = "status-live-dot pulse";
      text.textContent = state.activeRun.status === "queued"
        ? `Queued (#${state.activeRun.queue_position || 1})`
        : state.activeRun.stop_requested
        ? "Stopping..."
        : "Running";
    } else {
      dot.className = "status-live-dot";
      text.textContent = "Engine ready";
    }
    const cap = state.serverCapacity || { active: 0, max_concurrent: 2 };
    $("profile-text").textContent = cap.active > 0
      ? `Profile: default (${cap.active}/${cap.max_concurrent} active)`
      : "Profile: default";
  }

  function switchTab(tabName) {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
    if (tabName === "review") renderReview();
    if (tabName === "run") renderRun();
    if (tabName === "results") renderResults();
    if (tabName === "logs") {
      loadLogFiles().then(renderLogs);
    }
    if (tabName === "history") loadHistoryOverview();
  }

  // -------------------------------------------------------------------------
  // Initial Load
  // -------------------------------------------------------------------------

  async function loadInitialState() {
    try {
      const data = await api("/api/state");
      state.isWindows = !!data.is_windows;
      state.sessionTag = data.session_tag || "";
      state.serverCapacity = data.server_capacity || state.serverCapacity;
      state.actionTypes = data.action_types || [];
      state.excelName = data.excel_name;
      state.testCases = data.test_cases || [];
      state.activeRun = data.active_run || null;
      state.lastRun = data.last_run || null;
      state.runForm.browser_channel = state.isWindows ? "msedge" : "chromium";
      state.runForm.show_browser = state.isWindows;

      if (state.excelName) {
        $("dropzone-hint").textContent = `${state.excelName} • loaded`;
      }

      updateHeader();
      renderUploadSummary();
      renderReview();
      renderRun();
      renderResults();
      await loadLogFiles();
      renderLogs();

      if (state.activeRun && ["queued", "running"].includes(state.activeRun.status)) {
        connectRunStream(state.activeRun.run_id);
      }
    } catch (err) {
      toast(`Failed to load workspace: ${err.message}`, "error");
    }
  }

  // -------------------------------------------------------------------------
  // TAB 1: UPLOAD (Exact Screenshot 1)
  // -------------------------------------------------------------------------

  function setupUpload() {
    const dropzone = $("dropzone");
    const fileInput = $("file-input");
    const parseBtn = $("btn-parse");
    const parseRow = $("parse-action-row");

    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      const file = e.dataTransfer.files[0];
      if (file) selectFile(file);
    });
    fileInput.addEventListener("change", () => {
      if (fileInput.files[0]) selectFile(fileInput.files[0]);
    });

    function selectFile(file) {
      if (!file.name.toLowerCase().endsWith(".xlsx")) {
        toast("Please choose a valid .xlsx Excel workbook.", "warning");
        return;
      }
      state.pendingFile = file;
      $("dropzone-hint").textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
      parseRow.classList.remove("hidden");
      parseBtn.disabled = false;
      $("upload-status").textContent = "";
    }

    parseBtn.addEventListener("click", async () => {
      if (!state.pendingFile) return;
      parseBtn.disabled = true;
      $("upload-status").textContent = "Parsing workbook...";
      try {
        const fd = new FormData();
        fd.append("file", state.pendingFile);
        const data = await api("/api/upload", { method: "POST", body: fd });
        state.excelName = data.excel_name;
        state.testCases = data.test_cases || [];
        state.expandedReview.clear();
        state.pendingFile = null;
        $("upload-status").textContent = `Parsed ${state.testCases.length} test case(s)`;
        updateHeader();
        renderUploadSummary();
        renderReview();
        renderRun();
      } catch (err) {
        $("upload-status").textContent = "";
        toast(err.message, "error");
        parseBtn.disabled = false;
      }
    });
  }

  function renderUploadSummary() {
    const box = $("upload-summary");
    if (!state.testCases.length) {
      box.innerHTML = "";
      return;
    }
    const total = state.testCases.length;
    const totalSteps = state.testCases.reduce((s, tc) => s + tc.step_count, 0);
    const unresolvedCases = state.testCases.filter((tc) => tc.has_unresolved);
    const unresolvedSteps = state.testCases.reduce((s, tc) => s + tc.unresolved_count, 0);
    const ready = total - unresolvedCases.length;

    let html = `
      <div class="metrics-grid" style="margin-top:16px;">
        <div class="metric-card"><div class="metric-label">Total test cases</div><div class="metric-value">${total}</div></div>
        <div class="metric-card"><div class="metric-label">Total steps</div><div class="metric-value">${totalSteps}</div></div>
        <div class="metric-card"><div class="metric-label">Fully mapped</div><div class="metric-value">${ready}</div></div>
        <div class="metric-card"><div class="metric-label">Review required</div><div class="metric-value">${unresolvedCases.length}</div></div>
      </div>
    `;

    if (unresolvedCases.length > 0) {
      html += `
        <div class="alert alert-warning">
          <span>Action required: ${unresolvedCases.length} test case(s) contain ${unresolvedSteps} unresolved step(s). These steps could not be mapped with certainty and require manual review in the Review tab.</span>
        </div>
        <div class="expander open">
          <div class="expander-head" data-toggle-expander>
            <div class="expander-title"><span class="chev">›</span> Review unresolved test cases (${unresolvedCases.length})</div>
          </div>
          <div class="expander-body">
            ${unresolvedCases
              .map((tc, i) => {
                const uSteps = tc.steps.filter((s) => s.unresolved);
                return `
                  <div style="margin-bottom:12px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px;">
                      <strong class="mono">${i + 1}. ${esc(tc.name)}</strong>
                      ${badge(`${uSteps.length} unresolved`, "rose")}
                    </div>
                    <div class="muted" style="margin-bottom:4px;">Total steps: ${tc.step_count} | Unresolved: ${uSteps.length}${tc.description ? ` | ${esc(tc.description)}` : ""}</div>
                    ${uSteps
                      .map((s) => `<div class="muted" style="margin-left:14px;">• <span class="mono">Step ${s.step_no}</span>: <code>${esc(s.raw_text)}</code></div>`)
                      .join("")}
                  </div>
                `;
              })
              .join('<div class="divider" style="margin:10px 0;"></div>')}
          </div>
        </div>
      `;
    } else {
      html += `<div class="alert alert-success">All test cases and steps are recognized and ready for execution.</div>`;
    }

    box.innerHTML = html;
    box.querySelectorAll("[data-toggle-expander]").forEach((h) => {
      h.addEventListener("click", () => h.parentElement.classList.toggle("open"));
    });
  }

  // -------------------------------------------------------------------------
  // TAB 2: REVIEW (Exact Screenshot 2)
  // -------------------------------------------------------------------------

  async function syncSelection() {
    const selected_uids = state.testCases.filter((tc) => tc.selected).map((tc) => tc.uid);
    try {
      await api("/api/review/selection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selected_uids }),
      });
    } catch (err) {
      toast(err.message, "error");
    }
    updateHeader();
  }

  function replaceTc(updatedTc) {
    const idx = state.testCases.findIndex((t) => t.uid === updatedTc.uid);
    if (idx !== -1) state.testCases[idx] = updatedTc;
    updateHeader();
    renderUploadSummary();
    renderReview();
  }

  function renderStepEditor(tcUid, step, idx, total, isSub = false) {
    const opts = state.actionTypes
      .map((at) => `<option value="${esc(at)}" ${step.action_type === at ? "selected" : ""}>${esc(at)}</option>`)
      .join("");
    const sBadge = step.unresolved
      ? badge("UNKNOWN", "rose", true)
      : badge(step.action_type, step.interpretation_source === "override" ? "emerald" : "blue");

    return `
      <div class="step-row ${step.unresolved ? "unresolved" : ""}" data-step-row="${esc(step.uid)}">
        <div class="step-top">
          <div style="flex:1;min-width:0;">
            <strong>${isSub ? "Substep" : "Step"} ${esc(step.step_no)}</strong>: ${esc(step.raw_text || "(manual step)")} &nbsp;${sBadge}
          </div>
          <div style="display:flex;gap:4px;">
            <button class="btn btn-sm btn-icon" data-move-step="-1" data-tc="${esc(tcUid)}" data-step="${esc(step.uid)}" ${idx === 0 ? "disabled" : ""} title="Move up">↑</button>
            <button class="btn btn-sm btn-icon" data-move-step="1" data-tc="${esc(tcUid)}" data-step="${esc(step.uid)}" ${idx === total - 1 ? "disabled" : ""} title="Move down">↓</button>
            <button class="btn btn-sm btn-danger" data-del-step data-tc="${esc(tcUid)}" data-step="${esc(step.uid)}">Delete</button>
          </div>
        </div>
        <div class="step-edit-grid">
          <select class="select select-sm" data-field="action_type">${opts}</select>
          <input class="input input-sm" data-field="target" placeholder="Target element / path" value="${esc(step.target)}" />
          <input class="input input-sm" data-field="value" placeholder="Value (optional)" value="${esc(step.value)}" />
          <button class="btn btn-primary btn-sm" data-save-step data-tc="${esc(tcUid)}" data-step="${esc(step.uid)}">Save</button>
        </div>
      </div>
    `;
  }

  function renderReview() {
    const container = $("review-content");
    if (!state.testCases.length) {
      container.innerHTML = `<div class="alert alert-info">Upload and parse a test workbook in the Upload tab to inspect step mappings.</div>`;
      return;
    }

    const q = state.reviewSearch.trim().toLowerCase();
    const selectedCount = state.testCases.filter((t) => t.selected).length;
    const filtered = state.testCases.filter((tc) => {
      if (state.reviewOnlyUnresolved && !tc.has_unresolved) return false;
      if (!q) return true;
      return (
        tc.name.toLowerCase().includes(q) ||
        (tc.description && tc.description.toLowerCase().includes(q)) ||
        tc.steps.some((s) => (s.raw_text || "").toLowerCase().includes(q))
      );
    });

    let html = `
      <div class="review-search-wrap">
        <input class="input" id="rev-search" placeholder="Search test case by name or step keyword (e.g. Closing, OPEX, TI process)..." value="${esc(state.reviewSearch)}" />
        ${state.reviewSearch ? `<button class="btn" id="rev-clear">Clear</button>` : ""}
      </div>
      <div class="review-toolbar">
        <div>${badge(`${selectedCount} of ${state.testCases.length} test cases queued`, "blue")}</div>
        <div><button class="btn" id="rev-sel-all">Select all</button></div>
        <div><button class="btn" id="rev-desel-all">Deselect all</button></div>
        <div>
          <label class="checkbox-row">
            <input type="checkbox" id="rev-only-unresolved" ${state.reviewOnlyUnresolved ? "checked" : ""} />
            Show only test cases requiring review
          </label>
        </div>
      </div>
    `;

    if (!filtered.length) {
      html += `<div class="alert alert-info">${q ? `No test cases found matching "${esc(state.reviewSearch)}".` : "All test cases match your criteria."}</div>`;
    } else {
      for (const tc of filtered) {
        const isOpen = state.expandedReview.has(tc.uid) || (state.reviewOnlyUnresolved && tc.has_unresolved);
        const statusTag = tc.has_unresolved ? ` • ${tc.unresolved_count} unresolved` : "";
        const selTag = tc.selected ? " [Queued]" : " [Skipped]";
        const label = `${tc.name}  (${tc.step_count} steps${statusTag})${selTag}`;

        html += `
          <div class="tc-review-row">
            <input type="checkbox" class="tc-chk" data-tc-chk="${esc(tc.uid)}" ${tc.selected ? "checked" : ""} title="Include '${esc(tc.name)}' in execution run" />
            <div class="expander ${isOpen ? "open" : ""}">
              <div class="expander-head" data-rev-toggle="${esc(tc.uid)}">
                <div class="expander-title">
                  <span class="chev">›</span>
                  <span>${esc(label)}</span>
                </div>
              </div>
              <div class="expander-body">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap;">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    ${tc.has_unresolved ? badge("Review required", "rose", true) : badge("Ready", "emerald", true)}
                    ${tc.selected ? badge("Queued", "blue") : badge("Skipped", "neutral")}
                    ${tc.description ? `<span class="muted">${esc(tc.description)}</span>` : ""}
                  </div>
                  <button class="btn btn-sm btn-danger" data-del-tc="${esc(tc.uid)}">Delete test case</button>
                </div>
                ${tc.steps
                  .map((step, sIdx) => {
                    if (step.substeps && step.substeps.length > 0) {
                      return `
                        <div class="step-row ${step.unresolved ? "unresolved" : ""}">
                          <div class="step-top">
                            <div>
                              ${badge("Compound step", "blue")} &nbsp;<strong>Step ${step.step_no}</strong>: ${esc(step.raw_text)}
                              <span class="muted">(${step.substeps.length} sub-actions)</span>
                            </div>
                            <div style="display:flex;gap:4px;">
                              <button class="btn btn-sm btn-icon" data-move-step="-1" data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}" ${sIdx === 0 ? "disabled" : ""}>↑</button>
                              <button class="btn btn-sm btn-icon" data-move-step="1" data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}" ${sIdx === tc.steps.length - 1 ? "disabled" : ""}>↓</button>
                              <button class="btn btn-sm btn-danger" data-del-step data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}">Delete</button>
                            </div>
                          </div>
                          <div class="substep-wrap">
                            ${step.substeps.map((sub, si) => renderStepEditor(tc.uid, sub, si, step.substeps.length, true)).join("")}
                          </div>
                        </div>
                      `;
                    }
                    return renderStepEditor(tc.uid, step, sIdx, tc.steps.length, false);
                  })
                  .join("")}

                <div class="divider" style="margin:12px 0;"></div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;" data-add-step-box="${esc(tc.uid)}">
                  <input class="input input-sm" style="flex:1;min-width:220px;" data-new-raw placeholder="Add new step instruction..." />
                  <input class="input input-sm" style="width:95px;" type="number" min="1" data-new-pos placeholder="Position" />
                  <button class="btn btn-sm" data-add-step="${esc(tc.uid)}">+ Add step</button>
                </div>
              </div>
            </div>
          </div>
        `;
      }
    }

    container.innerHTML = html;

    const searchEl = $("rev-search");
    if (searchEl) {
      searchEl.addEventListener("input", (e) => {
        state.reviewSearch = e.target.value;
        const pos = e.target.selectionStart;
        renderReview();
        const ns = $("rev-search");
        if (ns) { ns.focus(); ns.setSelectionRange(pos, pos); }
      });
    }
    const clr = $("rev-clear");
    if (clr) clr.addEventListener("click", () => { state.reviewSearch = ""; renderReview(); });
    $("rev-only-unresolved").addEventListener("change", (e) => {
      state.reviewOnlyUnresolved = e.target.checked;
      renderReview();
    });
    $("rev-sel-all").addEventListener("click", async () => {
      const target = (state.reviewOnlyUnresolved || q) ? filtered : state.testCases;
      target.forEach((t) => (t.selected = true));
      await syncSelection();
      renderReview();
    });
    $("rev-desel-all").addEventListener("click", async () => {
      const target = (state.reviewOnlyUnresolved || q) ? filtered : state.testCases;
      target.forEach((t) => (t.selected = false));
      await syncSelection();
      renderReview();
    });

    container.querySelectorAll("[data-tc-chk]").forEach((chk) => {
      chk.addEventListener("change", async () => {
        const tc = state.testCases.find((t) => t.uid === chk.dataset.tcChk);
        if (tc) tc.selected = chk.checked;
        await syncSelection();
        renderReview();
      });
    });
    container.querySelectorAll("[data-rev-toggle]").forEach((head) => {
      head.addEventListener("click", () => {
        const uid = head.dataset.revToggle;
        if (state.expandedReview.has(uid)) state.expandedReview.delete(uid);
        else state.expandedReview.add(uid);
        head.parentElement.classList.toggle("open");
      });
    });
    container.querySelectorAll("[data-save-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const row = btn.closest("[data-step-row]");
        try {
          state.expandedReview.add(btn.dataset.tc);
          const data = await api(`/api/review/tc/${btn.dataset.tc}/step/${btn.dataset.step}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action_type: row.querySelector('[data-field="action_type"]').value,
              target: row.querySelector('[data-field="target"]').value,
              value: row.querySelector('[data-field="value"]').value,
              save_as_override: true,
            }),
          });
          replaceTc(data.test_case);
          toast("Step mapping saved", "success");
        } catch (err) { toast(err.message, "error"); }
      });
    });
    container.querySelectorAll("[data-move-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.expandedReview.add(btn.dataset.tc);
          const data = await api(`/api/review/tc/${btn.dataset.tc}/step/${btn.dataset.step}/move`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ direction: Number(btn.dataset.moveStep) }),
          });
          replaceTc(data.test_case);
        } catch (err) { toast(err.message, "error"); }
      });
    });
    container.querySelectorAll("[data-del-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.expandedReview.add(btn.dataset.tc);
          const data = await api(`/api/review/tc/${btn.dataset.tc}/step/${btn.dataset.step}`, { method: "DELETE" });
          replaceTc(data.test_case);
        } catch (err) { toast(err.message, "error"); }
      });
    });
    container.querySelectorAll("[data-del-tc]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/review/tc/${btn.dataset.delTc}`, { method: "DELETE" });
          state.testCases = state.testCases.filter((t) => t.uid !== btn.dataset.delTc);
          updateHeader(); renderUploadSummary(); renderReview();
          toast("Test case removed", "info");
        } catch (err) { toast(err.message, "error"); }
      });
    });
    container.querySelectorAll("[data-add-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const box = btn.closest("[data-add-step-box]");
        const raw_text = box.querySelector("[data-new-raw]").value.trim();
        const posRaw = box.querySelector("[data-new-pos]").value;
        if (!raw_text) { toast("Enter a step description first.", "warning"); return; }
        try {
          state.expandedReview.add(btn.dataset.addStep);
          const data = await api(`/api/review/tc/${btn.dataset.addStep}/step`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ raw_text, position: posRaw ? Number(posRaw) : null }),
          });
          replaceTc(data.test_case);
        } catch (err) { toast(err.message, "error"); }
      });
    });
  }

  // -------------------------------------------------------------------------
  // TAB 3: RUN (Exact Screenshot 3 + Queue + WebSocket + Fixed Stop Button)
  // -------------------------------------------------------------------------

  function renderRun() {
    const container = $("run-content");
    const run = state.activeRun;
    const isLive = run && ["queued", "running"].includes(run.status);

    if (!state.testCases.length && !isLive) {
      container.innerHTML = `<div class="alert alert-info">Upload and parse a test workbook in the Upload tab to configure and run tests.</div>`;
      return;
    }

    const selected = state.testCases.filter((t) => t.selected);
    const unresolved = selected.reduce((s, tc) => s + tc.unresolved_count, 0);
    let html = "";

    if (state.testCases.length > 0) {
      if (selected.length === 0) {
        html += `<div class="alert alert-error">No test cases selected for execution. Please select at least one test case in the Review tab.</div>`;
      } else if (selected.length < state.testCases.length) {
        html += `<div class="alert alert-info">Partial run queued: ${selected.length} of ${state.testCases.length} test cases will execute (${state.testCases.length - selected.length} skipped).</div>`;
      } else {
        html += `<div class="alert alert-success">Full suite queued: All ${selected.length} test cases will execute.</div>`;
      }

      if (selected.length > 0) {
        html += `
          <div class="expander">
            <div class="expander-head" data-toggle-expander>
              <div class="expander-title"><span class="chev">›</span> Queued test cases (${selected.length})</div>
            </div>
            <div class="expander-body">
              ${selected.map((tc, i) => `<div style="margin-bottom:4px;"><strong>${i + 1}.</strong> <code>${esc(tc.name)}</code> <span class="muted">(${tc.step_count} steps)</span></div>`).join("")}
            </div>
          </div>
        `;
      }

      if (unresolved > 0) {
        html += `<div class="alert alert-warning">Action required: ${unresolved} step(s) in selected test cases are unresolved. Fix them in the Review tab before running.</div>`;
      }
    }

    const disableLaunch = isLive || selected.length === 0 || unresolved > 0;

    html += `
      <form class="form-card" id="run-form" novalidate>
        <div class="field-group" style="margin-bottom:16px;">
          <div class="field-label-row">
            <label class="field-label" for="rf-url">Target application URL</label>
            ${helpIcon("Enter the URL of your Planning Analytics Workspace or web application.")}
          </div>
          <input class="input" id="rf-url" placeholder="https://your-paw-instance.domain.com/" value="${esc(state.runForm.base_url)}" ${isLive ? "disabled" : ""} />
        </div>

        <div class="form-grid-2">
          <div class="field-group">
            <label class="field-label" for="rf-user">Username</label>
            <input class="input" id="rf-user" value="${esc(state.runForm.username)}" ${isLive ? "disabled" : ""} />
          </div>
          <div class="field-group">
            <label class="field-label" for="rf-pass">Password</label>
            <div class="input-wrap">
              <input class="input" id="rf-pass" type="${state.showPassword ? "text" : "password"}" value="${esc(state.runForm.password)}" ${isLive ? "disabled" : ""} />
              <button type="button" class="eye-btn" id="btn-toggle-pw" title="Show/hide password">${state.showPassword ? EYE_OFF_SVG : EYE_SVG}</button>
            </div>
          </div>
        </div>

        <div class="form-grid-2">
          <div class="field-group">
            <div class="field-label-row">
              <label class="field-label" for="rf-timeout">Process execution wait timeout (minutes)</label>
              ${helpIcon("Maximum wait time for long running TM1 processes (default 200 mins) before timeout.")}
            </div>
            <div class="stepper-wrap">
              <input id="rf-timeout" type="number" min="1" max="600" step="1" value="${esc(state.runForm.process_timeout_minutes)}" ${isLive ? "disabled" : ""} />
              <button type="button" class="stepper-btn" id="btn-to-minus" ${isLive ? "disabled" : ""}>−</button>
              <button type="button" class="stepper-btn" id="btn-to-plus" ${isLive ? "disabled" : ""}>+</button>
            </div>
          </div>
          <div class="field-group">
            <div class="field-label-row">
              <label class="field-label" for="rf-browser">Browser engine</label>
              ${helpIcon(state.isWindows ? "Microsoft Edge is recommended on Windows enterprise workstations." : "Chromium (Bundled) runs headlessly on Linux/Railway.")}
            </div>
            <select class="select" id="rf-browser" ${!state.isWindows || isLive ? "disabled" : ""}>
              <option value="msedge" ${state.runForm.browser_channel === "msedge" ? "selected" : ""}>Microsoft Edge (Recommended)</option>
              <option value="chrome" ${state.runForm.browser_channel === "chrome" ? "selected" : ""}>Google Chrome</option>
              <option value="chromium" ${state.runForm.browser_channel === "chromium" ? "selected" : ""}>Chromium (Bundled)</option>
            </select>
          </div>
        </div>

        <div style="margin-bottom:14px;">
          <label class="checkbox-row">
            <input type="checkbox" id="rf-show" ${state.runForm.show_browser ? "checked" : ""} ${!state.isWindows || isLive ? "disabled" : ""} />
            Launch visible browser window (uncheck for headless mode)
          </label>
        </div>

        <button type="submit" class="btn" ${disableLaunch ? "disabled" : ""}>
          Launch execution (${selected.length} test cases)
        </button>
      </form>
    `;

    const shownRun = run || state.lastRun;
    if (shownRun) {
      const pct = shownRun.total > 0 ? Math.min(100, Math.round((shownRun.completed / shownRun.total) * 100)) : 0;
      const isQueued = shownRun.status === "queued";
      const isRunning = shownRun.status === "running";
      const statusBadge = isQueued
        ? badge(`Queued${shownRun.queue_position ? ` #${shownRun.queue_position}` : ""}`, "amber", true)
        : isRunning
        ? badge(shownRun.stop_requested ? "Stopping..." : "Running", shownRun.stop_requested ? "amber" : "blue", true)
        : shownRun.status === "completed"
        ? badge("Completed", "emerald")
        : shownRun.status === "stopped"
        ? badge("Stopped", "amber")
        : badge("Error", "rose");

      html += `
        <div class="progress-card" style="margin-top:16px;">
          <div class="progress-head">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <strong>Execution:</strong>
              <span id="run-status-badge">${statusBadge}</span>
              <span class="muted" id="run-progress-text">${shownRun.completed}/${shownRun.total} test cases completed${shownRun.last_case ? ` · ${esc(shownRun.last_case)} (${esc(shownRun.last_status)})` : ""}</span>
            </div>
            ${
              isLive
                ? `<button type="button" class="btn btn-danger btn-sm" id="btn-stop-run" ${shownRun.stop_requested ? "disabled" : ""}>
                     ■ ${shownRun.stop_requested ? "Stopping..." : isQueued ? "Cancel queued run" : "Stop execution"}
                   </button>`
                : ""
            }
          </div>
          <div class="progress-track">
            <div class="progress-fill" id="run-progress-fill" style="width:${pct}%;${shownRun.status === "completed" ? "background:var(--emerald);" : shownRun.status === "stopped" ? "background:var(--amber);" : ""}"></div>
          </div>
        </div>

        <div class="terminal-bar">
          <div style="display:flex;align-items:center;gap:8px;">
            <strong style="font-size:13px;">Live terminal output</strong>
            ${isLive ? badge("LIVE", "emerald", true) : ""}
          </div>
          <div style="display:flex;align-items:center;gap:10px;">
            <label class="checkbox-row" style="font-size:12px;height:auto;">
              <input type="checkbox" id="chk-autoscroll" ${state.autoScroll ? "checked" : ""} /> Auto-scroll
            </label>
            <button type="button" class="btn btn-sm" id="btn-log-bottom">Bottom</button>
            <button type="button" class="btn btn-sm" id="btn-log-copy">Copy</button>
          </div>
        </div>
        <div class="terminal-box" id="terminal-box">${(shownRun.logs || []).map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("") || `<div class="log-dim">Waiting for output...</div>`}</div>
      `;
    }

    container.innerHTML = html;

    container.querySelectorAll("[data-toggle-expander]").forEach((h) => {
      h.addEventListener("click", () => h.parentElement.classList.toggle("open"));
    });

    const form = $("run-form");
    if (form) {
      const syncForm = () => {
        state.runForm.base_url = $("rf-url").value;
        state.runForm.username = $("rf-user").value;
        state.runForm.password = $("rf-pass").value;
        state.runForm.process_timeout_minutes = Number($("rf-timeout").value || 200);
        state.runForm.browser_channel = $("rf-browser").value;
        state.runForm.show_browser = $("rf-show").checked;
      };
      ["rf-url", "rf-user", "rf-pass", "rf-timeout", "rf-browser", "rf-show"].forEach((id) => {
        const el = $(id);
        if (el) el.addEventListener("input", syncForm);
      });
      $("btn-toggle-pw").addEventListener("click", () => {
        state.showPassword = !state.showPassword;
        const pw = $("rf-pass");
        pw.type = state.showPassword ? "text" : "password";
        $("btn-toggle-pw").innerHTML = state.showPassword ? EYE_OFF_SVG : EYE_SVG;
      });
      $("btn-to-minus").addEventListener("click", () => {
        const el = $("rf-timeout");
        el.value = Math.max(1, Number(el.value || 200) - 5);
        syncForm();
      });
      $("btn-to-plus").addEventListener("click", () => {
        const el = $("rf-timeout");
        el.value = Math.min(600, Number(el.value || 200) + 5);
        syncForm();
      });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        syncForm();
        const url = state.runForm.base_url.trim();
        const user = state.runForm.username.trim();
        const timeoutNum = Number($("rf-timeout").value);
        const selectedUids = state.testCases.filter((t) => t.selected).map((t) => t.uid);

        if (!url) { toast("Please enter the target application URL.", "error"); $("rf-url").focus(); return; }
        if (!user) { toast("Please enter your username.", "error"); $("rf-user").focus(); return; }
        if (!Number.isFinite(timeoutNum) || timeoutNum < 1 || timeoutNum > 600) {
          toast("Process execution timeout must be between 1 and 600 minutes.", "error");
          $("rf-timeout").focus();
          return;
        }
        if (!selectedUids.length) { toast("No test cases selected. Select at least one in the Review tab.", "error"); return; }

        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.disabled = true;

        try {
          const data = await api("/api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...state.runForm,
              base_url: url,
              username: user,
              process_timeout_minutes: Math.round(timeoutNum),
              selected_uids: selectedUids,
            }),
          });
          state.activeRun = data.run;
          state.serverCapacity = data.server_capacity || state.serverCapacity;
          state.runForm.password = "";
          updateHeader();
          renderRun();
          connectRunStream(data.run.run_id);
        } catch (err) {
          toast(err.message, "error");
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }

    const stopBtn = $("btn-stop-run");
    if (stopBtn) {
      stopBtn.addEventListener("click", async () => {
        if (!state.activeRun) return;
        stopBtn.disabled = true;
        stopBtn.textContent = "■ Stopping...";
        try {
          const res = await api(`/api/runs/${state.activeRun.run_id}/stop`, { method: "POST" });
          state.activeRun.stop_requested = true;
          updateHeader();
          toast(res.result === "stopped" ? "Run cancelled." : "Stop signal sent — halting after current action.", "warning");
        } catch (err) {
          toast(`Stop failed: ${err.message}`, "error");
          stopBtn.disabled = false;
        }
      });
    }

    const chkAuto = $("chk-autoscroll");
    if (chkAuto) chkAuto.addEventListener("change", (e) => (state.autoScroll = e.target.checked));
    const btnBottom = $("btn-log-bottom");
    if (btnBottom) btnBottom.addEventListener("click", () => { const tb = $("terminal-box"); if (tb) tb.scrollTop = tb.scrollHeight; });
    const btnCopy = $("btn-log-copy");
    if (btnCopy) {
      btnCopy.addEventListener("click", async () => {
        const r = state.activeRun || state.lastRun;
        if (!r || !r.logs) return;
        try {
          await navigator.clipboard.writeText(r.logs.join("\n"));
          btnCopy.textContent = "Copied";
          setTimeout(() => (btnCopy.textContent = "Copy"), 1400);
        } catch (_) {}
      });
    }
    if (state.autoScroll) { const tb = $("terminal-box"); if (tb) tb.scrollTop = tb.scrollHeight; }
  }

  function connectRunStream(runId) {
    if (state.ws) { try { state.ws.close(); } catch (_) {} state.ws = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/runs/${encodeURIComponent(runId)}`);
    state.ws = ws;

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type !== "update") return;
      if (msg.server_capacity) state.serverCapacity = msg.server_capacity;

      if (!state.activeRun || state.activeRun.run_id !== runId) state.activeRun = { run_id: runId, logs: [] };
      Object.assign(state.activeRun, {
        status: msg.status,
        stop_requested: msg.stop_requested,
        error: msg.error,
        total: msg.total,
        completed: msg.completed,
        last_case: msg.last_case,
        last_status: msg.last_status,
        queue_position: msg.queue_position,
      });
      if (msg.new_logs && msg.new_logs.length > 0) {
        state.activeRun.logs = (state.activeRun.logs || []).concat(msg.new_logs);
        appendTerminalLines(msg.new_logs);
      }
      updateHeader();
      updateLiveProgressDOM(state.activeRun);

      if (["completed", "stopped", "error"].includes(msg.status)) {
        try { ws.close(); } catch (_) {}
        await finalizeRun(runId);
      }
    };

    const startFallbackPoll = () => {
      if (state.pollTimer) return;
      state.pollTimer = setInterval(async () => {
        try {
          const data = await api(`/api/runs/${encodeURIComponent(runId)}?include_results=false`);
          state.serverCapacity = data.server_capacity || state.serverCapacity;
          const prevLen = (state.activeRun && state.activeRun.logs ? state.activeRun.logs.length : 0);
          state.activeRun = data.run;
          if (data.run.logs.length > prevLen) appendTerminalLines(data.run.logs.slice(prevLen));
          updateHeader();
          updateLiveProgressDOM(data.run);
          if (["completed", "stopped", "error"].includes(data.run.status)) {
            clearInterval(state.pollTimer);
            state.pollTimer = null;
            await finalizeRun(runId);
          }
        } catch (_) {}
      }, 1200);
    };

    ws.onerror = startFallbackPoll;
    ws.onclose = () => {
      if (state.activeRun && state.activeRun.run_id === runId && ["queued", "running"].includes(state.activeRun.status)) {
        startFallbackPoll();
      }
    };
  }

  function appendTerminalLines(lines) {
    const tb = $("terminal-box");
    if (!tb) return;
    if (tb.children.length === 1 && tb.children[0].textContent === "Waiting for output...") tb.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const l of lines) {
      const div = document.createElement("div");
      div.className = `log-line ${logClass(l)}`;
      div.textContent = l;
      frag.appendChild(div);
    }
    tb.appendChild(frag);
    if (state.autoScroll) tb.scrollTop = tb.scrollHeight;
  }

  function updateLiveProgressDOM(r) {
    const badgeEl = $("run-status-badge");
    if (badgeEl) {
      badgeEl.innerHTML =
        r.status === "queued"
          ? badge(`Queued${r.queue_position ? ` #${r.queue_position}` : ""}`, "amber", true)
          : r.status === "running"
          ? badge(r.stop_requested ? "Stopping..." : "Running", r.stop_requested ? "amber" : "blue", true)
          : r.status === "completed"
          ? badge("Completed", "emerald")
          : r.status === "stopped"
          ? badge("Stopped", "amber")
          : badge("Error", "rose");
    }
    const txt = $("run-progress-text");
    if (txt) txt.textContent = `${r.completed}/${r.total} test cases completed${r.last_case ? ` · ${r.last_case} (${r.last_status})` : ""}`;
    const fill = $("run-progress-fill");
    if (fill && r.total > 0) fill.style.width = `${Math.min(100, Math.round((r.completed / r.total) * 100))}%`;
  }

  async function finalizeRun(runId) {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}?include_results=true`);
      state.lastRun = data.run;
      state.activeRun = null;
      state.serverCapacity = data.server_capacity || state.serverCapacity;
      updateHeader();
      renderRun();
      renderResults();
      await loadLogFiles();
      renderLogs();
    } catch (err) { toast(err.message, "error"); }
  }

  // -------------------------------------------------------------------------
  // TAB 4: RESULTS
  // -------------------------------------------------------------------------

  function renderResults() {
    const container = $("results-content");
    const run = state.lastRun;
    if (!run || !run.results || !run.results.length) {
      container.innerHTML = `<div class="alert alert-info">No test execution results available. Launch a test run in the Run tab to generate outcome reports.</div>`;
      return;
    }

    const results = run.results;
    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    const stopped = results.filter((r) => r.status === "STOPPED").length;
    const skipped = results.filter((r) => r.status === "SKIPPED").length;
    const pct = Math.round((passed / results.length) * 1000) / 10;
    const barColor = pct >= 80 ? "#10b981" : pct >= 50 ? "#f59e0b" : "#f43f5e";

    let html = `
      <div class="progress-card">
        <div class="progress-head">
          <span class="storage-label" style="margin:0;">Suite pass rate</span>
          <span class="mono" style="font-size:16px;font-weight:600;color:#fff;">${pct}% <span class="muted">(${passed}/${results.length} passed)</span></span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%;background:${barColor};"></div></div>
      </div>

      <div class="metrics-grid ${stopped ? "" : "cols-3"}">
        <div class="metric-card"><div class="metric-label">Passed</div><div class="metric-value">${passed}</div></div>
        <div class="metric-card"><div class="metric-label">Failed</div><div class="metric-value">${failed}</div></div>
        ${stopped ? `<div class="metric-card"><div class="metric-label">Stopped</div><div class="metric-value">${stopped}</div></div>` : ""}
        <div class="metric-card"><div class="metric-label">Skipped</div><div class="metric-value">${skipped}</div></div>
      </div>
    `;

    for (const r of results) {
      const bMap = { PASS: ["Passed", "emerald"], FAIL: ["Failed", "rose"], STOPPED: ["Stopped", "amber"], SKIPPED: ["Skipped", "neutral"] };
      const [lbl, variant] = bMap[r.status] || [r.status, "neutral"];
      const isOpen = state.expandedResults.has(r.test_case) || r.status === "FAIL" || r.status === "STOPPED";

      html += `
        <div class="expander ${isOpen ? "open" : ""}">
          <div class="expander-head" data-res-toggle="${esc(r.test_case)}">
            <div class="expander-title">
              <span class="chev">›</span>
              <span>${esc(r.test_case)} — ${lbl} (${r.duration_seconds}s)</span>
            </div>
          </div>
          <div class="expander-body">
            <div style="margin-bottom:10px;">${badge(lbl, variant, r.status === "FAIL")} &nbsp;<strong>Duration:</strong> <code>${r.duration_seconds}s</code></div>
            ${r.error ? `<div class="alert alert-error">Error: ${esc(r.error)}</div>` : ""}
            <div class="divider" style="margin:10px 0;"></div>
            <div style="font-weight:600;margin-bottom:8px;">Step execution breakdown</div>
            ${(r.step_results || []).map((s) => {
              const ok = s.status === "OK" || s.status === "PASS";
              const sB = ok ? badge("PASS", "emerald") : s.status === "FAIL" ? badge("FAIL", "rose") : badge("SKIP", "neutral");
              const desc = s.raw_text || s.target || s.action_type;
              return `
                <div style="margin-bottom:12px;">
                  <div><strong>Step ${s.step_no}</strong>: ${esc(desc)} &nbsp;${badge(s.action_type, "neutral")} ${sB} ${s.locator_tier_used ? badge(s.locator_tier_used, "blue") : ""}</div>
                  ${s.detail ? `<div class="muted mono" style="margin-left:14px;margin-top:2px;">↳ ${esc(s.detail)}</div>` : ""}
                  ${s.screenshot_rel ? `<img class="step-img" loading="lazy" data-zoom="${esc(imgUrl(s.screenshot_rel, true))}" src="${esc(imgUrl(s.screenshot_rel, false, 760))}" alt="Step ${s.step_no}" />` : ""}
                </div>
              `;
            }).join("")}
            ${
              r.screenshots && r.screenshots.length > 0
                ? `<div class="divider" style="margin:12px 0;"></div>
                   <label class="checkbox-row">
                     <input type="checkbox" data-gal-toggle="${esc(r.test_case)}" ${state.loadedGalleries.has(r.test_case) ? "checked" : ""} />
                     Load gallery thumbnails (${r.screenshots.length})
                   </label>
                   ${state.loadedGalleries.has(r.test_case)
                     ? `<div class="shot-grid">${r.screenshots.map((sp) => `<div class="shot-card"><img loading="lazy" data-zoom="${esc(imgUrl(sp.rel, true))}" src="${esc(imgUrl(sp.rel, false, 540))}" /><div class="muted mono">${esc(sp.name)}</div></div>`).join("")}</div>`
                     : ""}`
                : ""
            }
          </div>
        </div>
      `;
    }

    html += `
      <div class="divider"></div>
      <div class="section-headline" style="font-size:18px;">Export reports and diagnostics</div>
      <div class="export-row">
        <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/writeback">Updated Excel workbook</a>
        <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/diagnostic">Excel with screenshots</a>
        <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/zip">Screenshots and logs (.zip)</a>
      </div>
    `;

    container.innerHTML = html;
    container.querySelectorAll("[data-res-toggle]").forEach((h) => {
      h.addEventListener("click", () => {
        const key = h.dataset.resToggle;
        if (state.expandedResults.has(key)) state.expandedResults.delete(key);
        else state.expandedResults.add(key);
        h.parentElement.classList.toggle("open");
      });
    });
    container.querySelectorAll("[data-gal-toggle]").forEach((chk) => {
      chk.addEventListener("change", () => {
        if (chk.checked) state.loadedGalleries.add(chk.dataset.galToggle);
        else state.loadedGalleries.delete(chk.dataset.galToggle);
        renderResults();
      });
    });
    container.querySelectorAll("[data-zoom]").forEach((img) => {
      img.addEventListener("click", () => openLightbox(img.dataset.zoom));
    });
  }

  // -------------------------------------------------------------------------
  // TAB 5: LOGS (Exact Screenshot 4 — KPI cards + Full Log Explorer)
  // -------------------------------------------------------------------------

  async function loadLogFiles() {
    try {
      const data = await api("/api/logs/files");
      state.logsExplorer.files = data.files || [];
      if (!state.logsExplorer.dateFilter && state.logsExplorer.files.length > 0) {
        state.logsExplorer.dateFilter = state.logsExplorer.files[0].date;
      }
      if (state.logsExplorer.selectedFile !== "__current__" && !state.logsExplorer.files.some((f) => f.filename === state.logsExplorer.selectedFile)) {
        state.logsExplorer.selectedFile = (state.lastRun || state.activeRun) ? "__current__" : (state.logsExplorer.files[0]?.filename || "__current__");
      } else if (state.logsExplorer.selectedFile === "__current__" && !(state.lastRun || state.activeRun) && state.logsExplorer.files.length > 0) {
        state.logsExplorer.selectedFile = state.logsExplorer.files[0].filename;
      }
      if (state.logsExplorer.selectedFile !== "__current__" && state.logsExplorer.selectedFile) {
        const detail = await api(`/api/logs/files/${encodeURIComponent(state.logsExplorer.selectedFile)}`);
        state.logsExplorer.fileLines = detail.lines || [];
        state.logsExplorer.fileSizeKb = detail.size_kb || 0;
      }
    } catch (_) {}
  }

  function renderLogs() {
    const container = $("logs-content");
    const le = state.logsExplorer;
    const activeRun = state.lastRun || state.activeRun;
    const results = activeRun && activeRun.results ? activeRun.results : [];
    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL" || r.status === "STOPPED").length;

    const usingLive = le.selectedFile === "__current__" && activeRun;
    const rawLines = usingLive ? (activeRun.logs || []) : (le.fileLines || []);
    const activeLogSizeKb = usingLive
      ? Math.round((rawLines.join("\n").length / 1024) * 10) / 10
      : le.fileSizeKb;

    const filteredFiles = le.allDates || !le.dateFilter
      ? le.files
      : le.files.filter((f) => f.date === le.dateFilter);
    const selectableFiles = filteredFiles.length ? filteredFiles : le.files;

    const downloadHref = usingLive
      ? `/api/runs/${encodeURIComponent(activeRun.run_id)}/export/log`
      : le.selectedFile && le.selectedFile !== "__current__"
      ? `/api/logs/files/${encodeURIComponent(le.selectedFile)}/download`
      : "";

    const searchQ = le.searchText.trim().toLowerCase();
    const filteredLines = rawLines.filter((line) => {
      if (searchQ && !line.toLowerCase().includes(searchQ)) return false;
      if (le.category === "ERRORS" && !/fail|error|exception/i.test(line)) return false;
      if (le.category === "PASSES" && !/pass|success|complete/i.test(line)) return false;
      if (le.category === "STEPS" && !/step|action|navigate|click/i.test(line)) return false;
      if (le.category === "STOPS" && !/stop|cancel/i.test(line)) return false;
      if (le.fromTime || le.toTime) {
        const m = line.match(/\[(?:\d{4}-\d{2}-\d{2}\s+)?(\d{2}:\d{2}):\d{2}\]/);
        if (m) {
          const hm = m[1];
          if (le.fromTime && hm < le.fromTime) return false;
          if (le.toTime && hm > le.toTime) return false;
        }
      }
      return true;
    });

    const activeLabelPath = usingLive
      ? `Current session (${activeRun.run_id})`
      : le.selectedFile && le.selectedFile !== "__current__"
      ? `data/sessions/${state.sessionTag}/logs/${le.selectedFile}`
      : "No log file selected";

    const optionsHtml = [
      ...(activeRun ? [`<option value="__current__" ${le.selectedFile === "__current__" ? "selected" : ""}>Current session (Live in memory)</option>`] : []),
      ...selectableFiles.map((f) => `<option value="${esc(f.filename)}" ${le.selectedFile === f.filename ? "selected" : ""}>${esc(f.label)}</option>`),
    ].join("");

    let html = `
      <div class="metrics-grid">
        <div class="metric-card"><div class="metric-label">Total log entries</div><div class="metric-value">${rawLines.length}</div></div>
        <div class="metric-card"><div class="metric-label">Passed tests</div><div class="metric-value">${passed}</div></div>
        <div class="metric-card"><div class="metric-label">Failed / Stopped</div><div class="metric-value">${failed}</div></div>
        <div class="metric-card"><div class="metric-label">Saved log size</div><div class="metric-value">${activeLogSizeKb} KB</div></div>
      </div>

      <div style="max-width:54%;min-width:260px;">
        ${downloadHref
          ? `<a class="btn btn-full" href="${downloadHref}">Download active execution log (.log)</a>`
          : `<button class="btn btn-full" disabled>Download active execution log (.log)</button>`}
      </div>

      <div class="divider"></div>

      <h3 class="section-headline lg">Execution log explorer</h3>
      <p class="section-subheadline" style="margin-bottom:16px;">Search, inspect, and filter execution log entries by specific date, execution run, and time range.</p>

      <div class="form-grid-date-sel">
        <div class="date-and-all">
          <div class="field-group">
            <div class="field-label-row">
              <label class="field-label">Filter by run date</label>
              ${helpIcon("Select a date from the calendar to inspect that day's runs.")}
            </div>
            <input class="input" type="date" id="log-date" value="${esc(le.dateFilter)}" ${le.allDates ? "disabled" : ""} />
          </div>
          <label class="checkbox-row">
            <input type="checkbox" id="log-all-dates" ${le.allDates ? "checked" : ""} />
            All dates ${helpIcon("Toggle to show runs from all recorded dates.")}
          </label>
        </div>

        <div class="field-group">
          <div class="field-label-row">
            <label class="field-label">Select execution run file (${selectableFiles.length + (activeRun ? 1 : 0)} available)</label>
            ${helpIcon("Choose an execution run to load and inspect its logs.")}
          </div>
          <select class="select" id="log-file-select">${optionsHtml || `<option value="">No logs available yet</option>`}</select>
        </div>
      </div>

      <div style="margin:10px 0 16px;font-size:12.5px;color:#9b9b9b;">
        Active log file: <span class="active-log-pill">${esc(activeLabelPath)}</span> (${activeLogSizeKb} KB)
      </div>

      <div class="form-grid-logs">
        <div class="field-group">
          <label class="field-label">Search log text</label>
          <input class="input" id="log-search" placeholder="Filter by keyword (e.g. CLICK, ERROR, Clone Cube)..." value="${esc(le.searchText)}" />
        </div>
        <div class="field-group">
          <label class="field-label">Category filter</label>
          <select class="select" id="log-cat">
            <option value="ALL" ${le.category === "ALL" ? "selected" : ""}>All Logs</option>
            <option value="ERRORS" ${le.category === "ERRORS" ? "selected" : ""}>Errors / Failures</option>
            <option value="PASSES" ${le.category === "PASSES" ? "selected" : ""}>Passes</option>
            <option value="STEPS" ${le.category === "STEPS" ? "selected" : ""}>Steps / Actions</option>
            <option value="STOPS" ${le.category === "STOPS" ? "selected" : ""}>Stops</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label">From time</label>
          <input class="input" type="time" id="log-from" value="${esc(le.fromTime)}" />
        </div>
        <div class="field-group">
          <label class="field-label">To time</label>
          <input class="input" type="time" id="log-to" value="${esc(le.toTime)}" />
        </div>
      </div>

      <div class="terminal-box" style="height:380px;">
        ${filteredLines.map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("") || `<div class="log-dim">No log entries matched your filter.</div>`}
      </div>
    `;

    // Failure backtracking cards below explorer (when results exist)
    const failedCases = results.filter((r) => r.status === "FAIL" || r.status === "STOPPED");
    if (failedCases.length > 0) {
      if (!le.selectedTc || !failedCases.some((r) => r.test_case === le.selectedTc)) le.selectedTc = failedCases[0].test_case;
      const cur = failedCases.find((r) => r.test_case === le.selectedTc) || failedCases[0];
      const fStep = (cur.step_results || []).find((s) => s.status === "FAIL");
      const shotRel = cur.screenshot_rel || (fStep ? fStep.screenshot_rel : null);
      const tcLogs = cur.logs && cur.logs.length ? cur.logs : rawLines.slice(-25);

      html += `
        <div class="divider"></div>
        <div class="card">
          <div class="toolbar-row">
            <strong>Failure backtracking</strong>
            <select class="select select-sm" id="logs-fail-select" style="max-width:340px;">
              ${failedCases.map((r) => `<option value="${esc(r.test_case)}" ${r.test_case === cur.test_case ? "selected" : ""}>${esc(r.test_case)} [${esc(r.status)}]</option>`).join("")}
            </select>
          </div>
          <div class="split-2">
            <div>
              ${shotRel ? `<img class="step-img" style="max-width:100%;" data-zoom="${esc(imgUrl(shotRel, true))}" src="${esc(imgUrl(shotRel, false, 820))}" />` : `<div class="alert alert-info">No failure screenshot captured.</div>`}
            </div>
            <div class="terminal-box" style="height:300px;margin-top:8px;">
              ${tcLogs.map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("")}
            </div>
          </div>
        </div>
      `;
    }

    container.innerHTML = html;

    const ld = $("log-date");
    if (ld) ld.addEventListener("change", () => { le.dateFilter = ld.value; renderLogs(); });
    const la = $("log-all-dates");
    if (la) la.addEventListener("change", () => { le.allDates = la.checked; renderLogs(); });
    const ls = $("log-file-select");
    if (ls) {
      ls.addEventListener("change", async () => {
        le.selectedFile = ls.value;
        if (le.selectedFile !== "__current__" && le.selectedFile) {
          try {
            const detail = await api(`/api/logs/files/${encodeURIComponent(le.selectedFile)}`);
            le.fileLines = detail.lines || [];
            le.fileSizeKb = detail.size_kb || 0;
          } catch (_) {}
        }
        renderLogs();
      });
    }
    const lq = $("log-search");
    if (lq) lq.addEventListener("input", () => { le.searchText = lq.value; const p = lq.selectionStart; renderLogs(); const n = $("log-search"); if (n) { n.focus(); n.setSelectionRange(p, p); } });
    const lc = $("log-cat");
    if (lc) lc.addEventListener("change", () => { le.category = lc.value; renderLogs(); });
    const lf = $("log-from");
    if (lf) lf.addEventListener("change", () => { le.fromTime = lf.value; renderLogs(); });
    const lt = $("log-to");
    if (lt) lt.addEventListener("change", () => { le.toTime = lt.value; renderLogs(); });
    const lfs = $("logs-fail-select");
    if (lfs) lfs.addEventListener("change", () => { le.selectedTc = lfs.value; renderLogs(); });
    container.querySelectorAll("[data-zoom]").forEach((img) => img.addEventListener("click", () => openLightbox(img.dataset.zoom)));
  }

  // -------------------------------------------------------------------------
  // TAB 6: HISTORY (Exact Screenshot 5)
  // -------------------------------------------------------------------------

  async function loadHistoryOverview() {
    try {
      const data = await api("/api/history");
      state.history.storage = data.storage;
      state.history.runs = data.runs || [];
      renderHistory();
    } catch (err) { toast(`Could not load history: ${err.message}`, "error"); }
  }

  async function openHistoryRun(runName) {
    try {
      const data = await api(`/api/history/runs/${encodeURIComponent(runName)}`);
      state.history.selectedRun = runName;
      state.history.selectedTc = null;
      state.history.runDetail = data;
      state.history.tcsPage = 1;
      renderHistory();
    } catch (err) { toast(err.message, "error"); }
  }

  async function openHistoryTc(runName, tcName) {
    try {
      const data = await api(`/api/history/runs/${encodeURIComponent(runName)}/tc/${encodeURIComponent(tcName)}`);
      state.history.selectedTc = tcName;
      state.history.tcDetail = data;
      state.history.shotsPage = 1;
      renderHistory();
    } catch (err) { toast(err.message, "error"); }
  }

  function renderHistory() {
    const container = $("history-content");
    const h = state.history;
    const stInfo = h.storage || { total_mb: 0, screenshots_mb: 0, logs_mb: 0, total_runs: 0 };

    let html = `
      <div class="history-storage-row">
        <div class="storage-bar">
          <div>
            <div class="storage-label">Total storage</div>
            <div class="storage-big">${stInfo.total_mb} MB</div>
          </div>
          <div class="storage-div"></div>
          <div>
            <div class="storage-label">Screenshots</div>
            <div class="storage-med">${stInfo.screenshots_mb} MB <span class="muted">(${stInfo.total_runs} runs)</span></div>
          </div>
          <div class="storage-div"></div>
          <div>
            <div class="storage-label">Execution logs</div>
            <div class="storage-med">${stInfo.logs_mb} MB</div>
          </div>
        </div>
        <div class="expander ${h.cleanupOpen ? "open" : ""}" style="margin:0;">
          <div class="expander-head" id="hist-cleanup-toggle">
            <div class="expander-title"><span class="chev">›</span> Screenshot cleanup options</div>
          </div>
          <div class="expander-body">
            <div class="muted" style="margin-bottom:8px;">Permanently delete stored screenshots to free disk space. Execution logs are preserved.</div>
            <label class="checkbox-row" style="margin-bottom:8px;height:auto;">
              <input type="checkbox" id="hist-cleanup-confirm" ${h.cleanupConfirmed ? "checked" : ""} />
              Confirm permanent deletion of all screenshots
            </label>
            <button class="btn btn-danger btn-sm" id="hist-clear-all" ${!h.cleanupConfirmed ? "disabled" : ""}>Delete all screenshot archives</button>
          </div>
        </div>
      </div>

      <div class="divider"></div>

      <div class="breadcrumb-pill-row">
        <div class="pro-breadcrumbs">
          <span class="pro-breadcrumb-node">All runs</span>
          ${h.selectedRun ? `<span class="pro-breadcrumb-sep">›</span><span class="pro-breadcrumb-node">${esc(h.selectedRun)}</span>` : ""}
          ${h.selectedTc ? `<span class="pro-breadcrumb-sep">›</span><span class="pro-breadcrumb-node">${esc(h.selectedTc)}</span>` : ""}
        </div>
        ${h.selectedTc
          ? `<button class="btn btn-sm" id="hist-back-tcs">Back to test cases</button>`
          : h.selectedRun
          ? `<button class="btn btn-sm" id="hist-back-runs">Back to all runs</button>`
          : ""}
      </div>
    `;

    if (!h.selectedRun) {
      if (!h.runs.length) {
        html += `<div class="alert alert-info">No historical test runs found. Launch a test run in the Run tab to populate execution archives.</div>`;
      } else {
        const filtered = h.runs.filter((r) => {
          if (!h.allDates && h.dateFilter && r.date !== h.dateFilter) return false;
          if (h.search.trim() && !r.name.toLowerCase().includes(h.search.trim().toLowerCase())) return false;
          return true;
        });
        const pageSize = 9;
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        h.runsPage = Math.max(1, Math.min(h.runsPage, totalPages));
        const startIdx = (h.runsPage - 1) * pageSize;
        const endIdx = Math.min(startIdx + pageSize, filtered.length);
        const slice = filtered.slice(startIdx, endIdx);

        html += `
          <div class="form-grid-date-sel" style="margin-bottom:10px;">
            <div class="date-and-all">
              <div class="field-group">
                <div class="field-label-row">
                  <label class="field-label">Filter runs by date</label>
                  ${helpIcon("Select a date from the calendar to inspect that day's history runs.")}
                </div>
                <input class="input" type="date" id="hist-date" value="${esc(h.dateFilter || (h.runs[0] ? h.runs[0].date : ""))}" ${h.allDates ? "disabled" : ""} />
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="hist-all-dates" ${h.allDates ? "checked" : ""} />
                All dates ${helpIcon("Toggle to show runs from all recorded dates.")}
              </label>
            </div>
            <div class="field-group">
              <label class="field-label">Search run folder</label>
              <input class="input" id="hist-search" placeholder="Filter by run timestamp (e.g. 20261121)..." value="${esc(h.search)}" />
            </div>
          </div>

          <div class="muted" style="margin-bottom:6px;">Showing <strong>${filtered.length}</strong> of <strong>${h.runs.length}</strong> run folder(s). Click any folder to inspect test cases.</div>

          ${totalPages > 1 ? `
            <div class="pagination-bar">
              <button class="btn" id="hist-runs-prev" ${h.runsPage <= 1 ? "disabled" : ""}>← Previous</button>
              <div class="pagination-info">Showing <strong>${startIdx + 1}–${endIdx}</strong> of <strong>${filtered.length}</strong> run(s) (Page <strong>${h.runsPage}</strong> / ${totalPages})</div>
              <button class="btn" id="hist-runs-next" ${h.runsPage >= totalPages ? "disabled" : ""}>Next →</button>
            </div>` : ""}

          <div class="history-grid">
            ${slice.map((r) => `
              <div class="run-card">
                <div class="run-card-head">
                  <div class="run-card-icon">${FOLDER_SVG}</div>
                  <div>
                    <div class="run-card-name">${esc(r.name)}</div>
                    <div class="run-card-date">${esc(r.date)} at ${esc(r.time)}</div>
                  </div>
                </div>
                <div class="run-card-badges">
                  ${badge(`${r.tc_count} test cases`, "blue")}
                  ${badge(`${r.screenshot_count} shots`, "emerald")}
                  ${badge(`${r.size_mb} MB`, "neutral")}
                </div>
                <div class="run-card-actions">
                  <button class="btn" data-open-run="${esc(r.name)}">Open</button>
                  <button class="btn" data-del-run="${esc(r.name)}">Delete</button>
                </div>
              </div>
            `).join("")}
          </div>
        `;
      }
    } else if (!h.selectedTc) {
      const rd = h.runDetail || { test_cases: [], has_log: false };
      let tcs = rd.test_cases || [];
      if (h.tcSearch.trim()) {
        const kw = h.tcSearch.trim().toLowerCase();
        tcs = tcs.filter((t) => t.name.toLowerCase().includes(kw));
      }
      html += `
        <div class="toolbar-row">
          <input class="input" id="hist-tc-search" placeholder="Filter by test case name..." value="${esc(h.tcSearch)}" style="max-width:360px;" />
          ${rd.has_log ? `<a class="btn btn-sm" href="/api/history/runs/${encodeURIComponent(h.selectedRun)}/log">Download execution.log</a>` : ""}
        </div>
        <div class="history-grid">
          ${tcs.map((tc) => `
            <div class="run-card">
              <div class="run-card-head">
                <div class="run-card-icon">${DOC_SVG}</div>
                <div class="run-card-name">${esc(tc.name)}</div>
              </div>
              <div class="run-card-badges">
                ${badge(`${tc.screenshot_count} shots`, "emerald")}
                ${badge(`${tc.size_kb} KB`, "neutral")}
                ${tc.has_log ? badge("Log", "amber") : ""}
              </div>
              <button class="btn btn-full" data-open-tc="${esc(tc.name)}">Open test case</button>
            </div>
          `).join("")}
        </div>
      `;
    } else {
      const td = h.tcDetail || { screenshots: [], has_log: false, log_text: "" };
      const shots = (td.screenshots || []).filter((s) => !h.failuresOnly || s.is_failure);
      const totalPages = Math.max(1, Math.ceil(shots.length / h.shotsPageSize));
      h.shotsPage = Math.max(1, Math.min(h.shotsPage, totalPages));
      const slice = shots.slice((h.shotsPage - 1) * h.shotsPageSize, h.shotsPage * h.shotsPageSize);

      html += `
        ${td.has_log ? `
          <div class="expander" style="margin-bottom:14px;">
            <div class="expander-head" data-toggle-expander><div class="expander-title"><span class="chev">›</span> View test case log (test_case.log)</div></div>
            <div class="expander-body"><div class="terminal-box" style="height:240px;">${td.log_text.split("\n").map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("")}</div></div>
          </div>` : ""}
        <div class="toolbar-row">
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
            <select class="select select-sm" id="hist-page-size" style="width:120px;">
              ${[4, 8, 12, 24].map((n) => `<option value="${n}" ${h.shotsPageSize === n ? "selected" : ""}>${n} / page</option>`).join("")}
            </select>
            <label class="checkbox-row"><input type="checkbox" id="hist-fail-only" ${h.failuresOnly ? "checked" : ""} /> Failures only</label>
            <label class="checkbox-row"><input type="checkbox" id="hist-full-png" ${h.fullPng ? "checked" : ""} /> Full original PNG</label>
          </div>
          <span class="muted">${shots.length} screenshot(s)</span>
        </div>
        <div class="shot-grid cols-2">
          ${slice.map((s) => `
            <div class="shot-card">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                ${s.is_failure ? badge("Failure screenshot", "rose", true) : badge("Step screenshot", "blue")}
                <span class="muted mono">(${s.size_kb} KB)</span>
              </div>
              <img loading="lazy" data-zoom="${esc(imgUrl(s.rel, true))}" src="${esc(imgUrl(s.rel, h.fullPng, 720))}" alt="${esc(s.name)}" />
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <span class="muted mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;">${esc(s.name)}</span>
                <a class="btn btn-sm" href="${esc(imgUrl(s.rel, true))}" download="${esc(s.name)}">Save</a>
              </div>
            </div>
          `).join("")}
        </div>
        ${totalPages > 1 ? `
          <div class="pagination-bar">
            <button class="btn" id="hist-shots-prev" ${h.shotsPage <= 1 ? "disabled" : ""}>← Previous</button>
            <div class="pagination-info">Page <strong>${h.shotsPage}</strong> / ${totalPages}</div>
            <button class="btn" id="hist-shots-next" ${h.shotsPage >= totalPages ? "disabled" : ""}>Next →</button>
          </div>` : ""}
      `;
    }

    container.innerHTML = html;

    const ct = $("hist-cleanup-toggle");
    if (ct) ct.addEventListener("click", () => { h.cleanupOpen = !h.cleanupOpen; ct.parentElement.classList.toggle("open"); });
    const cc = $("hist-cleanup-confirm");
    if (cc) cc.addEventListener("change", () => { h.cleanupConfirmed = cc.checked; $("hist-clear-all").disabled = !cc.checked; });
    const ca = $("hist-clear-all");
    if (ca) ca.addEventListener("click", async () => {
      try {
        const res = await api("/api/history/screenshots", { method: "DELETE" });
        h.selectedRun = null; h.selectedTc = null; h.cleanupConfirmed = false;
        toast(`Deleted ${res.deleted_files} image(s), freed ${res.freed_mb} MB.`, "success");
        await loadHistoryOverview();
      } catch (err) { toast(err.message, "error"); }
    });

    const br = $("hist-back-runs"); if (br) br.addEventListener("click", () => { h.selectedRun = null; h.selectedTc = null; renderHistory(); });
    const bt = $("hist-back-tcs"); if (bt) bt.addEventListener("click", () => { h.selectedTc = null; renderHistory(); });
    const ad = $("hist-all-dates"); if (ad) ad.addEventListener("change", () => { h.allDates = ad.checked; h.runsPage = 1; renderHistory(); });
    const hd = $("hist-date"); if (hd) hd.addEventListener("change", () => { h.dateFilter = hd.value; h.runsPage = 1; renderHistory(); });
    const hs = $("hist-search"); if (hs) hs.addEventListener("input", () => { h.search = hs.value; h.runsPage = 1; const p = hs.selectionStart; renderHistory(); const n = $("hist-search"); if (n) { n.focus(); n.setSelectionRange(p, p); } });
    const tcs = $("hist-tc-search"); if (tcs) tcs.addEventListener("input", () => { h.tcSearch = tcs.value; renderHistory(); });
    const ps = $("hist-page-size"); if (ps) ps.addEventListener("change", () => { h.shotsPageSize = Number(ps.value); h.shotsPage = 1; renderHistory(); });
    const fo = $("hist-fail-only"); if (fo) fo.addEventListener("change", () => { h.failuresOnly = fo.checked; h.shotsPage = 1; renderHistory(); });
    const fp = $("hist-full-png"); if (fp) fp.addEventListener("change", () => { h.fullPng = fp.checked; renderHistory(); });
    const rp = $("hist-runs-prev"); if (rp) rp.addEventListener("click", () => { h.runsPage--; renderHistory(); });
    const rn = $("hist-runs-next"); if (rn) rn.addEventListener("click", () => { h.runsPage++; renderHistory(); });
    const sp = $("hist-shots-prev"); if (sp) sp.addEventListener("click", () => { h.shotsPage--; renderHistory(); });
    const sn = $("hist-shots-next"); if (sn) sn.addEventListener("click", () => { h.shotsPage++; renderHistory(); });

    container.querySelectorAll("[data-open-run]").forEach((b) => b.addEventListener("click", () => openHistoryRun(b.dataset.openRun)));
    container.querySelectorAll("[data-del-run]").forEach((b) => b.addEventListener("click", async () => {
      try {
        await api(`/api/history/runs/${encodeURIComponent(b.dataset.delRun)}`, { method: "DELETE" });
        toast(`Deleted ${b.dataset.delRun}`, "info");
        await loadHistoryOverview();
      } catch (err) { toast(err.message, "error"); }
    }));
    container.querySelectorAll("[data-open-tc]").forEach((b) => b.addEventListener("click", () => openHistoryTc(h.selectedRun, b.dataset.openTc)));
    container.querySelectorAll("[data-toggle-expander]").forEach((hdEl) => hdEl.addEventListener("click", () => hdEl.parentElement.classList.toggle("open")));
    container.querySelectorAll("[data-zoom]").forEach((img) => img.addEventListener("click", () => openLightbox(img.dataset.zoom)));
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".tab-btn").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
    $("btn-history-refresh").addEventListener("click", loadHistoryOverview);
    $("lightbox-close").addEventListener("click", closeLightbox);
    $("lightbox").addEventListener("click", (e) => { if (e.target === $("lightbox")) closeLightbox(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeLightbox(); });
    setupUpload();
    loadInitialState();
  });
})();
