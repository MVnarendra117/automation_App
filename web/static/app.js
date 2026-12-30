/* ==========================================================================
   PAW Automation Studio — FastAPI SPA Client
   Matches the 6-tab Streamlit workflow with multi-user isolation,
   WebSocket live logs, and working remote Stop execution.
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
    activeRun: null,      // live queued/running run snapshot
    lastRun: null,        // completed/stopped/error run snapshot (with results)
    ws: null,
    pollTimer: null,
    autoScroll: true,
    reviewSearch: "",
    reviewOnlyUnresolved: false,
    expandedReview: new Set(),
    expandedResults: new Set(),
    loadedGalleries: new Set(),
    logSelectedTc: "",
    logFilterText: "",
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
      shotsPageSize: 8,
      failuresOnly: false,
      fullPng: false,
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

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function badge(text, variant = "neutral", dot = false) {
    const dotHtml = dot ? '<span class="status-live-dot"></span>' : "";
    return `<span class="badge-clean badge-${variant}">${dotHtml}${esc(text)}</span>`;
  }

  function imgUrl(rel, full = false, w = 760) {
    return `/api/files/image?path=${encodeURIComponent(rel)}&full=${full ? "true" : "false"}&w=${w}`;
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
      "position:fixed;bottom:20px;right:20px;z-index:10000;max-width:420px;box-shadow:0 12px 32px rgba(0,0,0,0.55);margin:0;";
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
  // Header & Tab Switching
  // -------------------------------------------------------------------------

  function updateHeader() {
    $("workspace-badge").textContent = state.sessionTag
      ? `Private workspace · ${state.sessionTag}`
      : "Private workspace";

    const cap = state.serverCapacity || { active: 0, queued: 0, max_concurrent: 2 };
    const qText = cap.queued > 0 ? ` · ${cap.queued} queued` : "";
    $("capacity-badge").textContent = `Server: ${cap.active}/${cap.max_concurrent} active${qText}`;

    const isLive = state.activeRun && ["queued", "running"].includes(state.activeRun.status);
    $("live-pill").classList.toggle("hidden", !isLive);
    $("badge-run").classList.toggle("hidden", !isLive);

    const unresolved = state.testCases.reduce((acc, tc) => acc + tc.unresolved_count, 0);
    const revBadge = $("badge-review");
    if (unresolved > 0) {
      revBadge.textContent = `${unresolved}!`;
      revBadge.className = "tab-count warn";
    } else if (state.testCases.length > 0) {
      revBadge.textContent = String(state.testCases.length);
      revBadge.className = "tab-count";
    } else {
      revBadge.className = "tab-count hidden";
    }

    const resBadge = $("badge-results");
    if (state.lastRun && state.lastRun.results && state.lastRun.results.length > 0) {
      resBadge.textContent = String(state.lastRun.results.length);
      resBadge.className = "tab-count";
    } else {
      resBadge.className = "tab-count hidden";
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tabName);
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
    if (tabName === "history") loadHistoryOverview();
    if (tabName === "review") renderReview();
    if (tabName === "run") renderRun();
    if (tabName === "results") renderResults();
    if (tabName === "logs") renderLogs();
  }

  // -------------------------------------------------------------------------
  // Bootstrap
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
        $("dropzone-title").textContent = `Loaded: ${state.excelName}`;
      }

      updateHeader();
      renderUploadSummary();
      renderReview();
      renderRun();
      renderResults();
      renderLogs();

      if (state.activeRun && ["queued", "running"].includes(state.activeRun.status)) {
        connectRunStream(state.activeRun.run_id);
      }
    } catch (err) {
      toast(`Failed to load workspace: ${err.message}`, "error");
    }
  }

  // -------------------------------------------------------------------------
  // TAB 1: UPLOAD
  // -------------------------------------------------------------------------

  function setupUpload() {
    const dropzone = $("dropzone");
    const fileInput = $("file-input");
    const parseBtn = $("btn-parse");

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
        toast("Please choose an .xlsx Excel workbook.", "warning");
        return;
      }
      state.pendingFile = file;
      $("dropzone-title").textContent = file.name;
      $("dropzone-sub").textContent = `${(file.size / 1024).toFixed(1)} KB — click "Parse workbook" to load`;
      parseBtn.disabled = false;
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
        $("upload-status").textContent = `Parsed ${state.testCases.length} test case(s) from ${state.excelName}`;
        $("dropzone-sub").textContent = "Uploaded workbook is loaded in your private workspace";
        updateHeader();
        renderUploadSummary();
        renderReview();
        renderRun();
        toast("Workbook parsed successfully!", "success");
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
      <div class="metrics-grid">
        <div class="metric-card"><div class="metric-label">Total test cases</div><div class="metric-value">${total}</div></div>
        <div class="metric-card"><div class="metric-label">Total steps</div><div class="metric-value">${totalSteps}</div></div>
        <div class="metric-card"><div class="metric-label">Fully mapped</div><div class="metric-value green">${ready}</div></div>
        <div class="metric-card"><div class="metric-label">Review required</div><div class="metric-value ${unresolvedCases.length ? "red" : "green"}">${unresolvedCases.length}</div></div>
      </div>
    `;

    if (unresolvedCases.length > 0) {
      html += `
        <div class="alert alert-warning">
          <div>
            <strong>Action required:</strong> ${unresolvedCases.length} test case(s) contain ${unresolvedSteps} unresolved step(s).
            Review and map them in the <strong>Review</strong> tab before running.
          </div>
          <button class="btn btn-sm" id="btn-goto-review">Open Review →</button>
        </div>
        <div class="expander open">
          <div class="expander-head" data-toggle-expander>
            <div class="expander-title"><span class="chev">▸</span> Review unresolved test cases (${unresolvedCases.length})</div>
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
                    ${uSteps
                      .map(
                        (s) =>
                          `<div class="muted" style="margin-left:14px;">• <span class="mono">Step ${s.step_no}</span>: <code>${esc(s.raw_text)}</code>${
                            s.expected_result_text ? ` (Expected: ${esc(s.expected_result_text)})` : ""
                          }</div>`
                      )
                      .join("")}
                  </div>
                `;
              })
              .join('<div class="divider" style="margin:10px 0;"></div>')}
          </div>
        </div>
      `;
    } else {
      html += `
        <div class="alert alert-success">
          <div>All ${total} test case(s) and ${totalSteps} step(s) are recognized and ready for execution.</div>
          <button class="btn btn-primary btn-sm" id="btn-goto-run">Configure Run →</button>
        </div>
      `;
    }

    box.innerHTML = html;
    box.querySelectorAll("[data-toggle-expander]").forEach((h) => {
      h.addEventListener("click", () => h.parentElement.classList.toggle("open"));
    });
    const toRev = $("btn-goto-review");
    if (toRev) toRev.addEventListener("click", () => switchTab("review"));
    const toRun = $("btn-goto-run");
    if (toRun) toRun.addEventListener("click", () => switchTab("run"));
  }

  // -------------------------------------------------------------------------
  // TAB 2: REVIEW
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
      .map(
        (at) =>
          `<option value="${esc(at)}" ${step.action_type === at ? "selected" : ""}>${esc(at)}</option>`
      )
      .join("");
    const statusBadge = step.unresolved
      ? badge("UNKNOWN", "rose", true)
      : badge(step.action_type, step.interpretation_source === "override" ? "emerald" : "blue");

    return `
      <div class="step-row ${step.unresolved ? "unresolved" : ""}" data-step-row="${esc(step.uid)}">
        <div class="step-top">
          <div style="min-width:0;flex:1;">
            <strong>${isSub ? "Substep" : "Step"} ${esc(step.step_no)}</strong>:
            <span>${esc(step.raw_text || "(manual step)")}</span>
            &nbsp;${statusBadge}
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
      container.innerHTML = `<div class="alert alert-info">Upload and parse a test workbook in the <strong>Upload</strong> tab to inspect step mappings.</div>`;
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
      <div class="toolbar-row">
        <div style="flex:1;min-width:240px;display:flex;gap:8px;">
          <input class="input" id="rev-search" placeholder="Search test case by name or step keyword..." value="${esc(state.reviewSearch)}" />
          ${state.reviewSearch ? `<button class="btn" id="rev-clear">Clear</button>` : ""}
        </div>
      </div>
      <div class="toolbar-row">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${badge(`${selectedCount} of ${state.testCases.length} test cases queued`, "blue")}
          <button class="btn btn-sm" id="rev-sel-all">Select all</button>
          <button class="btn btn-sm" id="rev-desel-all">Deselect all</button>
        </div>
        <label class="checkbox-row">
          <input type="checkbox" id="rev-only-unresolved" ${state.reviewOnlyUnresolved ? "checked" : ""} />
          Show only test cases requiring review
        </label>
      </div>
    `;

    if (!filtered.length) {
      html += `<div class="alert alert-info">No test cases match your current filter.</div>`;
    } else {
      for (const tc of filtered) {
        const isOpen =
          state.expandedReview.has(tc.uid) ||
          (state.reviewOnlyUnresolved && tc.has_unresolved);
        const statusB = tc.has_unresolved
          ? badge(`${tc.unresolved_count} unresolved`, "rose", true)
          : badge("Ready", "emerald", true);
        const qB = tc.selected ? badge("Queued", "blue") : badge("Skipped", "neutral");

        html += `
          <div class="tc-review-row">
            <input type="checkbox" class="tc-chk" data-tc-chk="${esc(tc.uid)}" ${tc.selected ? "checked" : ""} title="Include in run" />
            <div class="expander ${isOpen ? "open" : ""}" data-rev-exp="${esc(tc.uid)}">
              <div class="expander-head" data-rev-toggle="${esc(tc.uid)}">
                <div class="expander-title">
                  <span class="chev">▸</span>
                  <span class="mono">${esc(tc.name)}</span>
                  <span class="muted">(${tc.step_count} steps)</span>
                  ${statusB} ${qB}
                </div>
              </div>
              <div class="expander-body">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap;">
                  <span class="muted">${esc(tc.description || "Edit step mappings below; changes save immediately to your private session.")}</span>
                  <button class="btn btn-sm btn-danger" data-del-tc="${esc(tc.uid)}">Delete test case</button>
                </div>
                ${tc.steps
                  .map((step, sIdx) => {
                    if (step.substeps && step.substeps.length > 0) {
                      return `
                        <div class="step-row ${step.unresolved ? "unresolved" : ""}">
                          <div class="step-top">
                            <div>
                              ${badge("Compound step", "blue")}
                              &nbsp;<strong>Step ${step.step_no}</strong>: ${esc(step.raw_text)}
                              <span class="muted">(${step.substeps.length} sub-actions)</span>
                            </div>
                            <div style="display:flex;gap:4px;">
                              <button class="btn btn-sm btn-icon" data-move-step="-1" data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}" ${sIdx === 0 ? "disabled" : ""}>↑</button>
                              <button class="btn btn-sm btn-icon" data-move-step="1" data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}" ${sIdx === tc.steps.length - 1 ? "disabled" : ""}>↓</button>
                              <button class="btn btn-sm btn-danger" data-del-step data-tc="${esc(tc.uid)}" data-step="${esc(step.uid)}">Delete</button>
                            </div>
                          </div>
                          <div class="substep-wrap">
                            ${step.substeps
                              .map((sub, si) => renderStepEditor(tc.uid, sub, si, step.substeps.length, true))
                              .join("")}
                          </div>
                        </div>
                      `;
                    }
                    return renderStepEditor(tc.uid, step, sIdx, tc.steps.length, false);
                  })
                  .join("")}

                <div class="divider" style="margin:12px 0;"></div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;" data-add-step-box="${esc(tc.uid)}">
                  <input class="input input-sm" style="flex:1;min-width:220px;" data-new-raw placeholder="Add new step instruction (e.g. Click 'Save' button)..." />
                  <input class="input input-sm" style="width:95px;" type="number" min="1" data-new-pos placeholder="Position" title="Optional 1-based position" />
                  <button class="btn btn-sm" data-add-step="${esc(tc.uid)}">+ Add step</button>
                </div>
              </div>
            </div>
          </div>
        `;
      }
    }

    container.innerHTML = html;

    // Bind Review events
    const searchEl = $("rev-search");
    if (searchEl) {
      searchEl.addEventListener("input", (e) => {
        state.reviewSearch = e.target.value;
        const pos = e.target.selectionStart;
        renderReview();
        const ns = $("rev-search");
        if (ns) {
          ns.focus();
          ns.setSelectionRange(pos, pos);
        }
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
        const payload = {
          action_type: row.querySelector('[data-field="action_type"]').value,
          target: row.querySelector('[data-field="target"]').value,
          value: row.querySelector('[data-field="value"]').value,
          save_as_override: true,
        };
        try {
          state.expandedReview.add(btn.dataset.tc);
          const data = await api(`/api/review/tc/${btn.dataset.tc}/step/${btn.dataset.step}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          replaceTc(data.test_case);
          toast("Step mapping saved", "success");
        } catch (err) {
          toast(err.message, "error");
        }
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
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    container.querySelectorAll("[data-del-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          state.expandedReview.add(btn.dataset.tc);
          const data = await api(`/api/review/tc/${btn.dataset.tc}/step/${btn.dataset.step}`, {
            method: "DELETE",
          });
          replaceTc(data.test_case);
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    container.querySelectorAll("[data-del-tc]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/review/tc/${btn.dataset.delTc}`, { method: "DELETE" });
          state.testCases = state.testCases.filter((t) => t.uid !== btn.dataset.delTc);
          updateHeader();
          renderUploadSummary();
          renderReview();
          toast("Test case removed from suite", "info");
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });

    container.querySelectorAll("[data-add-step]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const box = btn.closest("[data-add-step-box]");
        const raw_text = box.querySelector("[data-new-raw]").value.trim();
        const posRaw = box.querySelector("[data-new-pos]").value;
        if (!raw_text) {
          toast("Enter a step description first.", "warning");
          return;
        }
        try {
          state.expandedReview.add(btn.dataset.addStep);
          const data = await api(`/api/review/tc/${btn.dataset.addStep}/step`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              raw_text,
              position: posRaw ? Number(posRaw) : null,
            }),
          });
          replaceTc(data.test_case);
          toast("Step added", "success");
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });
  }

  // -------------------------------------------------------------------------
  // TAB 3: RUN (with Queue + WebSocket Live Logs + Remote-Safe Stop)
  // -------------------------------------------------------------------------

  function logClass(line) {
    if (line.includes("PASS") || line.includes("SUCCESS") || line.toLowerCase().includes("complete")) return "log-pass";
    if (line.includes("FAIL") || line.includes("Error") || line.toLowerCase().includes("exception")) return "log-fail";
    if (line.includes("STOP") || line.includes("Stop") || line.includes("Cancelled")) return "log-stop";
    if (line.includes("Step") || line.includes("Action") || line.includes("Navigate")) return "log-step";
    if (line.includes("Start") || line.includes("Ready") || line.includes("Suite") || line.includes("Queued")) return "log-info";
    return "log-dim";
  }

  function renderRun() {
    const container = $("run-content");
    const run = state.activeRun;
    const isLive = run && ["queued", "running"].includes(run.status);

    let html = "";

    if (!state.testCases.length && !isLive) {
      container.innerHTML = `<div class="alert alert-info">Upload and parse a test workbook in the <strong>Upload</strong> tab to configure and run tests.</div>`;
      return;
    }

    const selected = state.testCases.filter((t) => t.selected);
    const unresolved = selected.reduce((s, tc) => s + tc.unresolved_count, 0);

    if (state.testCases.length > 0) {
      if (selected.length === 0) {
        html += `<div class="alert alert-error">No test cases selected for execution. Select at least one test case in the <strong>Review</strong> tab.</div>`;
      } else if (selected.length < state.testCases.length) {
        html += `<div class="alert alert-info">Partial run queued: <strong>${selected.length} of ${state.testCases.length}</strong> test cases will execute (${state.testCases.length - selected.length} skipped).</div>`;
      } else {
        html += `<div class="alert alert-success">Full suite queued: All <strong>${selected.length}</strong> test case(s) will execute.</div>`;
      }
      if (unresolved > 0) {
        html += `<div class="alert alert-warning">Action required: <strong>${unresolved}</strong> step(s) in selected test cases are unresolved. Fix them in the <strong>Review</strong> tab before running.</div>`;
      }
    }

    const disableLaunch = isLive || selected.length === 0 || unresolved > 0;
    const browserHelp = state.isWindows
      ? "Microsoft Edge is recommended on Windows workstations."
      : "Linux cloud container automatically runs headless Chromium.";

    html += `
      <form class="card" id="run-form">
        <div class="field-group">
          <label class="field-label">Target application URL</label>
          <input class="input" id="rf-url" placeholder="https://your-app.domain.com/" value="${esc(state.runForm.base_url)}" ${isLive ? "disabled" : ""} />
        </div>
        <div class="form-grid">
          <div class="field-group" style="margin:0;">
            <label class="field-label">Username</label>
            <input class="input" id="rf-user" value="${esc(state.runForm.username)}" ${isLive ? "disabled" : ""} />
          </div>
          <div class="field-group" style="margin:0;">
            <label class="field-label">Password <span class="muted">(never saved to disk)</span></label>
            <input class="input" id="rf-pass" type="password" value="${esc(state.runForm.password)}" ${isLive ? "disabled" : ""} />
          </div>
        </div>
        <div class="form-grid">
          <div class="field-group" style="margin:0;">
            <label class="field-label">Process execution wait timeout (minutes)</label>
            <input class="input" id="rf-timeout" type="number" min="1" max="600" value="${esc(state.runForm.process_timeout_minutes)}" ${isLive ? "disabled" : ""} />
          </div>
          <div class="field-group" style="margin:0;">
            <label class="field-label">Browser engine</label>
            <select class="select" id="rf-browser" ${!state.isWindows || isLive ? "disabled" : ""}>
              <option value="msedge" ${state.runForm.browser_channel === "msedge" ? "selected" : ""}>Microsoft Edge (Recommended)</option>
              <option value="chrome" ${state.runForm.browser_channel === "chrome" ? "selected" : ""}>Google Chrome</option>
              <option value="chromium" ${state.runForm.browser_channel === "chromium" ? "selected" : ""}>Chromium (Bundled)</option>
            </select>
            <span class="muted">${esc(browserHelp)}</span>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:10px;">
          <label class="checkbox-row">
            <input type="checkbox" id="rf-show" ${state.runForm.show_browser ? "checked" : ""} ${!state.isWindows || isLive ? "disabled" : ""} />
            Launch visible browser window ${!state.isWindows ? "(headless required on Linux/Railway)" : "(uncheck for headless mode)"}
          </label>
          <button type="submit" class="btn btn-primary" ${disableLaunch ? "disabled" : ""}>
            Launch execution (${selected.length} test case${selected.length === 1 ? "" : "s"})
          </button>
        </div>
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
        <div class="progress-card" style="margin-top:16px;" id="live-progress-card">
          <div class="progress-head">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <strong>Execution:</strong>
              <span id="run-status-badge">${statusBadge}</span>
              <span class="muted" id="run-progress-text">${shownRun.completed}/${shownRun.total} test cases completed${shownRun.last_case ? ` · Last: ${esc(shownRun.last_case)} (${esc(shownRun.last_status)})` : ""}</span>
            </div>
            ${
              isLive
                ? `<button type="button" class="btn btn-danger btn-sm" id="btn-stop-run" ${shownRun.stop_requested ? "disabled" : ""}>
                     ■ ${shownRun.stop_requested ? "Stopping..." : isQueued ? "Cancel queued run" : "Stop execution"}
                   </button>`
                : shownRun.has_results
                ? `<button type="button" class="btn btn-sm" id="btn-goto-results">View Results →</button>`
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
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <label class="checkbox-row" style="font-size:12px;">
              <input type="checkbox" id="chk-autoscroll" ${state.autoScroll ? "checked" : ""} />
              Auto-scroll
            </label>
            <button type="button" class="btn btn-sm" id="btn-log-bottom">Bottom</button>
            <button type="button" class="btn btn-sm" id="btn-log-copy">Copy</button>
          </div>
        </div>
        <div class="terminal-box" id="terminal-box">${(shownRun.logs || []).map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("") || `<div class="log-dim">Waiting for output...</div>`}</div>
      `;
    }

    container.innerHTML = html;

    // Form bindings
    const form = $("run-form");
    if (form) {
      ["rf-url", "rf-user", "rf-pass", "rf-timeout", "rf-browser", "rf-show"].forEach((id) => {
        const el = $(id);
        if (!el) return;
        el.addEventListener("input", () => {
          state.runForm.base_url = $("rf-url").value;
          state.runForm.username = $("rf-user").value;
          state.runForm.password = $("rf-pass").value;
          state.runForm.process_timeout_minutes = Number($("rf-timeout").value || 200);
          state.runForm.browser_channel = $("rf-browser").value;
          state.runForm.show_browser = $("rf-show").checked;
        });
      });

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        state.runForm.base_url = $("rf-url").value.trim();
        state.runForm.username = $("rf-user").value.trim();
        state.runForm.password = $("rf-pass").value;
        state.runForm.process_timeout_minutes = Number($("rf-timeout").value || 200);
        state.runForm.browser_channel = $("rf-browser").value;
        state.runForm.show_browser = $("rf-show").checked;

        try {
          const data = await api("/api/runs", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(state.runForm),
          });
          state.activeRun = data.run;
          state.serverCapacity = data.server_capacity || state.serverCapacity;
          state.runForm.password = ""; // Clear from client memory after sending
          updateHeader();
          renderRun();
          connectRunStream(data.run.run_id);
        } catch (err) {
          toast(err.message, "error");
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
          toast(
            res.result === "stopped"
              ? "Run cancelled."
              : "Stop signal sent — halting after current action.",
            "warning"
          );
        } catch (err) {
          toast(`Stop failed: ${err.message}`, "error");
          stopBtn.disabled = false;
        }
      });
    }

    const toRes = $("btn-goto-results");
    if (toRes) toRes.addEventListener("click", () => switchTab("results"));

    const chkAuto = $("chk-autoscroll");
    if (chkAuto) chkAuto.addEventListener("change", (e) => (state.autoScroll = e.target.checked));

    const btnBottom = $("btn-log-bottom");
    if (btnBottom) {
      btnBottom.addEventListener("click", () => {
        const tb = $("terminal-box");
        if (tb) tb.scrollTop = tb.scrollHeight;
      });
    }

    const btnCopy = $("btn-log-copy");
    if (btnCopy) {
      btnCopy.addEventListener("click", async () => {
        const r = state.activeRun || state.lastRun;
        if (!r || !r.logs) return;
        try {
          await navigator.clipboard.writeText(r.logs.join("\n"));
          btnCopy.textContent = "Copied!";
          setTimeout(() => (btnCopy.textContent = "Copy"), 1400);
        } catch (_) {
          toast("Clipboard blocked by browser", "warning");
        }
      });
    }

    if (state.autoScroll) {
      const tb = $("terminal-box");
      if (tb) tb.scrollTop = tb.scrollHeight;
    }
  }

  function connectRunStream(runId) {
    if (state.ws) {
      try { state.ws.close(); } catch (_) {}
      state.ws = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws/runs/${encodeURIComponent(runId)}`);
    state.ws = ws;

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type !== "update") return;
      if (msg.server_capacity) state.serverCapacity = msg.server_capacity;

      if (!state.activeRun || state.activeRun.run_id !== runId) {
        state.activeRun = { run_id: runId, logs: [] };
      }
      state.activeRun.status = msg.status;
      state.activeRun.stop_requested = msg.stop_requested;
      state.activeRun.error = msg.error;
      state.activeRun.total = msg.total;
      state.activeRun.completed = msg.completed;
      state.activeRun.last_case = msg.last_case;
      state.activeRun.last_status = msg.last_status;
      state.activeRun.queue_position = msg.queue_position;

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

    ws.onerror = () => {
      // Seamless polling fallback if proxy interrupts WebSocket
      if (!state.pollTimer) {
        state.pollTimer = setInterval(async () => {
          try {
            const data = await api(`/api/runs/${encodeURIComponent(runId)}?include_results=false`);
            state.serverCapacity = data.server_capacity || state.serverCapacity;
            const prevLen = (state.activeRun && state.activeRun.logs ? state.activeRun.logs.length : 0);
            state.activeRun = data.run;
            if (data.run.logs.length > prevLen) {
              appendTerminalLines(data.run.logs.slice(prevLen));
            }
            updateHeader();
            updateLiveProgressDOM(data.run);
            if (["completed", "stopped", "error"].includes(data.run.status)) {
              clearInterval(state.pollTimer);
              state.pollTimer = null;
              await finalizeRun(runId);
            }
          } catch (_) {}
        }, 1200);
      }
    };
  }

  function appendTerminalLines(lines) {
    const tb = $("terminal-box");
    if (!tb) return;
    if (tb.children.length === 1 && tb.children[0].textContent === "Waiting for output...") {
      tb.innerHTML = "";
    }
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
    if (txt) {
      txt.textContent = `${r.completed}/${r.total} test cases completed${r.last_case ? ` · Last: ${r.last_case} (${r.last_status})` : ""}`;
    }
    const fill = $("run-progress-fill");
    if (fill && r.total > 0) {
      fill.style.width = `${Math.min(100, Math.round((r.completed / r.total) * 100))}%`;
    }
  }

  async function finalizeRun(runId) {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    try {
      const data = await api(`/api/runs/${encodeURIComponent(runId)}?include_results=true`);
      state.lastRun = data.run;
      state.activeRun = null;
      state.serverCapacity = data.server_capacity || state.serverCapacity;
      updateHeader();
      renderRun();
      renderResults();
      renderLogs();
      if (data.run.status === "completed") toast("Test suite finished! Open Results to inspect.", "success");
      else if (data.run.status === "stopped") toast("Test run stopped.", "warning");
      else toast(`Test run ended with error: ${data.run.error || "Unknown"}`, "error");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  // -------------------------------------------------------------------------
  // TAB 4: RESULTS
  // -------------------------------------------------------------------------

  function renderResults() {
    const container = $("results-content");
    const run = state.lastRun;
    if (!run || !run.results || !run.results.length) {
      container.innerHTML = `<div class="alert alert-info">No test execution results available yet. Launch a test run in the <strong>Run</strong> tab to generate reports.</div>`;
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
          <span class="metric-label">Suite pass rate</span>
          <span class="mono" style="font-size:16px;font-weight:600;color:#fff;">${pct}% <span class="muted">(${passed}/${results.length} passed)</span></span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${pct}%;background:${barColor};"></div>
        </div>
      </div>

      <div class="metrics-grid ${stopped ? "" : "cols-3"}">
        <div class="metric-card"><div class="metric-label">Passed</div><div class="metric-value green">${passed}</div></div>
        <div class="metric-card"><div class="metric-label">Failed</div><div class="metric-value red">${failed}</div></div>
        ${stopped ? `<div class="metric-card"><div class="metric-label">Stopped</div><div class="metric-value amber">${stopped}</div></div>` : ""}
        <div class="metric-card"><div class="metric-label">Skipped</div><div class="metric-value">${skipped}</div></div>
      </div>
    `;

    for (const r of results) {
      const bMap = {
        PASS: ["Passed", "emerald"],
        FAIL: ["Failed", "rose"],
        STOPPED: ["Stopped", "amber"],
        SKIPPED: ["Skipped", "neutral"],
      };
      const [lbl, variant] = bMap[r.status] || [r.status, "neutral"];
      const isOpen = state.expandedResults.has(r.test_case) || r.status === "FAIL" || r.status === "STOPPED";

      html += `
        <div class="expander ${isOpen ? "open" : ""}">
          <div class="expander-head" data-res-toggle="${esc(r.test_case)}">
            <div class="expander-title">
              <span class="chev">▸</span>
              <span>${esc(r.test_case)}</span>
              ${badge(lbl, variant, r.status === "FAIL")}
              <span class="muted mono">${r.duration_seconds}s</span>
            </div>
          </div>
          <div class="expander-body">
            ${r.error ? `<div class="alert alert-error">${esc(r.error)}</div>` : ""}
            <div style="font-weight:600;margin-bottom:8px;">Step execution breakdown</div>
            ${(r.step_results || [])
              .map((s) => {
                const ok = s.status === "OK" || s.status === "PASS";
                const sB = ok ? badge("PASS", "emerald") : s.status === "FAIL" ? badge("FAIL", "rose") : badge("SKIP", "neutral");
                const desc = s.raw_text || s.target || s.action_type;
                return `
                  <div style="margin-bottom:12px;">
                    <div>
                      <strong>Step ${s.step_no}</strong>: ${esc(desc)}
                      &nbsp;${badge(s.action_type, "neutral")} ${sB}
                      ${s.locator_tier_used ? `&nbsp;${badge(s.locator_tier_used, "blue")}` : ""}
                    </div>
                    ${s.detail ? `<div class="muted mono" style="margin-left:14px;margin-top:2px;">↳ ${esc(s.detail)}</div>` : ""}
                    ${
                      s.screenshot_rel
                        ? `<img class="step-img" loading="lazy" data-zoom="${esc(imgUrl(s.screenshot_rel, true))}" src="${esc(imgUrl(s.screenshot_rel, false, 760))}" alt="Step ${s.step_no}" />`
                        : ""
                    }
                  </div>
                `;
              })
              .join("")}

            ${
              r.screenshots && r.screenshots.length > 0
                ? `
                  <div class="divider" style="margin:12px 0;"></div>
                  <label class="checkbox-row">
                    <input type="checkbox" data-gal-toggle="${esc(r.test_case)}" ${state.loadedGalleries.has(r.test_case) ? "checked" : ""} />
                    Load captured screenshot gallery (${r.screenshots.length})
                  </label>
                  ${
                    state.loadedGalleries.has(r.test_case)
                      ? `<div class="shot-grid">
                           ${r.screenshots
                             .map(
                               (sp) => `
                                 <div class="shot-card">
                                   <img loading="lazy" data-zoom="${esc(imgUrl(sp.rel, true))}" src="${esc(imgUrl(sp.rel, false, 540))}" alt="${esc(sp.name)}" />
                                   <div class="muted mono">${esc(sp.name)}</div>
                                 </div>
                               `
                             )
                             .join("")}
                         </div>`
                      : ""
                  }
                `
                : ""
            }
          </div>
        </div>
      `;
    }

    html += `
      <div class="divider"></div>
      <div class="card">
        <strong>Export reports and diagnostics</strong>
        <div class="muted" style="margin-top:2px;">Download reports strictly for this private test run.</div>
        <div class="export-row">
          <a class="btn btn-primary" href="/api/runs/${encodeURIComponent(run.run_id)}/export/writeback">Updated Excel workbook (.xlsx)</a>
          <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/diagnostic">Excel with screenshots (.xlsx)</a>
          <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/zip">Screenshots and logs (.zip)</a>
          <a class="btn" href="/api/runs/${encodeURIComponent(run.run_id)}/export/log">Full execution log (.log)</a>
        </div>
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
  // TAB 5: LOGS & FAILURE BACKTRACKING
  // -------------------------------------------------------------------------

  function renderLogs() {
    const container = $("logs-content");
    const run = state.lastRun || state.activeRun;
    if (!run) {
      container.innerHTML = `<div class="alert alert-info">No test execution logs available yet. Run a test suite first.</div>`;
      return;
    }

    const results = run.results || [];
    const failedCases = results.filter((r) => r.status === "FAIL" || r.status === "STOPPED");
    const selectable = failedCases.length ? failedCases : results;
    let html = "";

    if (selectable.length > 0) {
      if (!state.logSelectedTc || !selectable.some((r) => r.test_case === state.logSelectedTc)) {
        state.logSelectedTc = selectable[0].test_case;
      }
      const cur = selectable.find((r) => r.test_case === state.logSelectedTc) || selectable[0];
      const failingStep = (cur.step_results || []).find((s) => s.status === "FAIL");
      const shotRel = cur.screenshot_rel || (failingStep ? failingStep.screenshot_rel : null);
      const tcLogs = cur.logs && cur.logs.length ? cur.logs : (run.logs || []).slice(-35);

      const errTxt = (cur.error || (failingStep ? failingStep.detail : "")).toLowerCase();
      let diagnosis = `Execution halted with error: ${cur.error || "Unknown"}. Cross-reference the log trace with the screenshot.`;
      if (errTxt.includes("input field")) {
        diagnosis = "The DOM was searched for parameter inputs matching the prompt label, but no visible field was found. Check whether the modal opened or update the step target in Review.";
      } else if (errTxt.includes("timeout") || errTxt.includes("timed out")) {
        diagnosis = "Process execution or page settling timed out before completion appeared. Try increasing the process timeout in Run.";
      } else if (errTxt.includes("could not find") || errTxt.includes("button")) {
        diagnosis = "Target element could not be located in the active DOM. Inspect the screenshot to verify which tab/dialog was open.";
      }

      html += `
        <div class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
            <div style="min-width:260px;flex:1;">
              <label class="field-label">Inspect test case</label>
              <select class="select select-sm" id="logs-tc-select" style="margin-top:4px;">
                ${selectable
                  .map((r) => `<option value="${esc(r.test_case)}" ${r.test_case === cur.test_case ? "selected" : ""}>${esc(r.test_case)} [${esc(r.status)}]</option>`)
                  .join("")}
              </select>
            </div>
            <div style="display:flex;gap:8px;">
              <a class="btn btn-sm" href="/api/runs/${encodeURIComponent(run.run_id)}/export/log">Download .log</a>
              ${results.length ? `<a class="btn btn-sm" href="/api/runs/${encodeURIComponent(run.run_id)}/export/zip">Download .zip</a>` : ""}
            </div>
          </div>

          <div class="split-2">
            <div>
              <strong style="font-size:13px;">Failure / latest screenshot</strong>
              ${
                shotRel
                  ? `<img class="step-img" style="max-width:100%;" data-zoom="${esc(imgUrl(shotRel, true))}" src="${esc(imgUrl(shotRel, false, 820))}" alt="Failure snapshot" />`
                  : `<div class="alert alert-info" style="margin-top:8px;">No screenshot captured for this test case.</div>`
              }
            </div>
            <div>
              <strong style="font-size:13px;">Pre-failure log trace</strong>
              <div class="terminal-box" style="height:310px;margin-top:8px;">
                ${tcLogs.map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("") || `<div class="log-dim">No log entries recorded.</div>`}
              </div>
            </div>
          </div>
          ${cur.status !== "PASS" ? `<div class="alert alert-info" style="margin-top:14px;margin-bottom:0;"><strong>Root cause guidance:</strong> ${esc(diagnosis)}</div>` : ""}
        </div>
        <div class="divider"></div>
      `;
    }

    const q = state.logFilterText.trim().toLowerCase();
    const filteredLogs = (run.logs || []).filter((l) => !q || l.toLowerCase().includes(q));
    html += `
      <div class="toolbar-row">
        <strong>Full console log (${filteredLogs.length} lines)</strong>
        <input class="input input-sm" style="max-width:280px;" id="logs-filter-input" placeholder="Filter log lines..." value="${esc(state.logFilterText)}" />
      </div>
      <div class="terminal-box" style="height:380px;">
        ${filteredLogs.map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("") || `<div class="log-dim">No log entries matched your filter.</div>`}
      </div>
    `;

    container.innerHTML = html;

    const sel = $("logs-tc-select");
    if (sel) sel.addEventListener("change", () => { state.logSelectedTc = sel.value; renderLogs(); });
    const flt = $("logs-filter-input");
    if (flt) {
      flt.addEventListener("input", () => {
        state.logFilterText = flt.value;
        const pos = flt.selectionStart;
        renderLogs();
        const nf = $("logs-filter-input");
        if (nf) { nf.focus(); nf.setSelectionRange(pos, pos); }
      });
    }
    container.querySelectorAll("[data-zoom]").forEach((img) => {
      img.addEventListener("click", () => openLightbox(img.dataset.zoom));
    });
  }

  // -------------------------------------------------------------------------
  // TAB 6: PRIVATE HISTORY EXPLORER
  // -------------------------------------------------------------------------

  async function loadHistoryOverview() {
    try {
      const data = await api("/api/history");
      state.history.storage = data.storage;
      state.history.runs = data.runs || [];
      renderHistory();
    } catch (err) {
      toast(`Could not load history: ${err.message}`, "error");
    }
  }

  async function openHistoryRun(runName) {
    try {
      const data = await api(`/api/history/runs/${encodeURIComponent(runName)}`);
      state.history.selectedRun = runName;
      state.history.selectedTc = null;
      state.history.runDetail = data;
      state.history.tcsPage = 1;
      renderHistory();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function openHistoryTc(runName, tcName) {
    try {
      const data = await api(`/api/history/runs/${encodeURIComponent(runName)}/tc/${encodeURIComponent(tcName)}`);
      state.history.selectedTc = tcName;
      state.history.tcDetail = data;
      state.history.shotsPage = 1;
      renderHistory();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function renderHistory() {
    const container = $("history-content");
    const h = state.history;
    const stInfo = h.storage || { total_mb: 0, screenshots_mb: 0, logs_mb: 0, total_runs: 0 };

    let html = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:14px;">
        <div class="storage-bar">
          <div>
            <div class="metric-label">Your storage</div>
            <div class="mono" style="font-size:18px;font-weight:600;color:#fff;">${stInfo.total_mb} MB</div>
          </div>
          <div class="storage-div"></div>
          <div>
            <div class="metric-label">Screenshots</div>
            <div class="mono" style="font-size:14px;color:#fff;">${stInfo.screenshots_mb} MB <span class="muted">(${stInfo.total_runs} runs)</span></div>
          </div>
          <div class="storage-div"></div>
          <div>
            <div class="metric-label">Execution logs</div>
            <div class="mono" style="font-size:14px;color:#fff;">${stInfo.logs_mb} MB</div>
          </div>
        </div>
        <button class="btn btn-danger btn-sm" id="hist-clear-all" ${stInfo.total_runs === 0 ? "disabled" : ""}>Delete all my screenshots</button>
      </div>

      <div class="toolbar-row">
        <div class="breadcrumbs">
          <span>All runs</span>
          ${h.selectedRun ? `<span>›</span><strong>${esc(h.selectedRun)}</strong>` : ""}
          ${h.selectedTc ? `<span>›</span><strong>${esc(h.selectedTc)}</strong>` : ""}
        </div>
        <div>
          ${
            h.selectedTc
              ? `<button class="btn btn-sm" id="hist-back-tcs">← Back to test cases</button>`
              : h.selectedRun
              ? `<button class="btn btn-sm" id="hist-back-runs">← Back to all runs</button>`
              : ""
          }
        </div>
      </div>
    `;

    // View 1: All runs
    if (!h.selectedRun) {
      if (!h.runs.length) {
        html += `<div class="alert alert-info">No historical test runs in your private workspace yet. Launch a run in the <strong>Run</strong> tab to build history.</div>`;
      } else {
        const filtered = h.runs.filter((r) => {
          if (!h.allDates && h.dateFilter && r.date !== h.dateFilter) return false;
          if (h.search.trim() && !r.name.toLowerCase().includes(h.search.trim().toLowerCase())) return false;
          return true;
        });
        const pageSize = 9;
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        h.runsPage = Math.max(1, Math.min(h.runsPage, totalPages));
        const slice = filtered.slice((h.runsPage - 1) * pageSize, h.runsPage * pageSize);

        html += `
          <div class="toolbar-row">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <input class="input input-sm" type="date" id="hist-date" value="${esc(h.dateFilter)}" ${h.allDates ? "disabled" : ""} style="width:165px;" />
              <label class="checkbox-row" style="font-size:12.5px;">
                <input type="checkbox" id="hist-all-dates" ${h.allDates ? "checked" : ""} /> All dates
              </label>
            </div>
            <input class="input input-sm" id="hist-search" placeholder="Search run folder..." value="${esc(h.search)}" style="max-width:260px;" />
          </div>
          <div class="history-grid">
            ${slice
              .map(
                (r) => `
                  <div class="card" style="margin:0;">
                    <div class="mono" style="font-weight:600;color:#fff;font-size:13px;">${esc(r.name)}</div>
                    <div class="muted" style="margin-bottom:10px;">${esc(r.date)} at ${esc(r.time)}</div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
                      ${badge(`${r.tc_count} test cases`, "blue")}
                      ${badge(`${r.screenshot_count} shots`, "emerald")}
                      ${badge(`${r.size_mb} MB`, "neutral")}
                    </div>
                    <div style="display:flex;gap:8px;">
                      <button class="btn btn-primary btn-sm" style="flex:1;" data-open-run="${esc(r.name)}">Open</button>
                      <button class="btn btn-sm btn-danger" data-del-run="${esc(r.name)}">Delete</button>
                    </div>
                  </div>
                `
              )
              .join("")}
          </div>
          ${
            totalPages > 1
              ? `<div class="pagination-bar">
                   <button class="btn btn-sm" id="hist-runs-prev" ${h.runsPage <= 1 ? "disabled" : ""}>← Previous</button>
                   <span class="muted">Page ${h.runsPage} / ${totalPages} (${filtered.length} runs)</span>
                   <button class="btn btn-sm" id="hist-runs-next" ${h.runsPage >= totalPages ? "disabled" : ""}>Next →</button>
                 </div>`
              : ""
          }
        `;
      }
    }
    // View 2: Test cases in a run
    else if (!h.selectedTc) {
      const rd = h.runDetail || { test_cases: [], has_log: false };
      let tcs = rd.test_cases || [];
      if (h.tcSearch.trim()) {
        const kw = h.tcSearch.trim().toLowerCase();
        tcs = tcs.filter((t) => t.name.toLowerCase().includes(kw));
      }
      html += `
        <div class="toolbar-row">
          <input class="input input-sm" id="hist-tc-search" placeholder="Search test cases..." value="${esc(h.tcSearch)}" style="max-width:300px;" />
          ${rd.has_log ? `<a class="btn btn-sm" href="/api/history/runs/${encodeURIComponent(h.selectedRun)}/log">Download execution.log</a>` : ""}
        </div>
        <div class="history-grid">
          ${tcs
            .map(
              (tc) => `
                <div class="card" style="margin:0;">
                  <div class="mono" style="font-weight:600;color:#fff;font-size:12.5px;word-break:break-word;margin-bottom:8px;">${esc(tc.name)}</div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
                    ${badge(`${tc.screenshot_count} shots`, "emerald")}
                    ${badge(`${tc.size_kb} KB`, "neutral")}
                    ${tc.has_log ? badge("Log", "amber") : ""}
                  </div>
                  <button class="btn btn-sm" style="width:100%;" data-open-tc="${esc(tc.name)}">Open test case</button>
                </div>
              `
            )
            .join("")}
        </div>
      `;
    }
    // View 3: Screenshots inside a test case
    else {
      const td = h.tcDetail || { screenshots: [], has_log: false, log_text: "" };
      const shots = (td.screenshots || []).filter((s) => !h.failuresOnly || s.is_failure);
      const totalPages = Math.max(1, Math.ceil(shots.length / h.shotsPageSize));
      h.shotsPage = Math.max(1, Math.min(h.shotsPage, totalPages));
      const slice = shots.slice((h.shotsPage - 1) * h.shotsPageSize, h.shotsPage * h.shotsPageSize);

      html += `
        <div class="toolbar-row">
          <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
            <label class="checkbox-row" style="font-size:12.5px;">
              <input type="checkbox" id="hist-fail-only" ${h.failuresOnly ? "checked" : ""} /> Failures only
            </label>
            <label class="checkbox-row" style="font-size:12.5px;">
              <input type="checkbox" id="hist-full-png" ${h.fullPng ? "checked" : ""} /> Full original PNG
            </label>
          </div>
          <span class="muted">${shots.length} screenshot(s)</span>
        </div>
        ${
          td.has_log
            ? `<div class="expander" style="margin-bottom:12px;">
                 <div class="expander-head" data-toggle-expander><div class="expander-title"><span class="chev">▸</span> View test_case.log</div></div>
                 <div class="expander-body"><div class="terminal-box" style="height:240px;">${td.log_text.split("\n").map((l) => `<div class="log-line ${logClass(l)}">${esc(l)}</div>`).join("")}</div></div>
               </div>`
            : ""
        }
        <div class="shot-grid cols-2">
          ${slice
            .map(
              (s) => `
                <div class="shot-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    ${s.is_failure ? badge("Failure", "rose", true) : badge("Step", "blue")}
                    <span class="muted mono">${s.size_kb} KB</span>
                  </div>
                  <img loading="lazy" data-zoom="${esc(imgUrl(s.rel, true))}" src="${esc(imgUrl(s.rel, h.fullPng, 720))}" alt="${esc(s.name)}" />
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                    <span class="muted mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;">${esc(s.name)}</span>
                    <a class="btn btn-sm" href="${esc(imgUrl(s.rel, true))}" download="${esc(s.name)}">Save</a>
                  </div>
                </div>
              `
            )
            .join("")}
        </div>
        ${
          totalPages > 1
            ? `<div class="pagination-bar">
                 <button class="btn btn-sm" id="hist-shots-prev" ${h.shotsPage <= 1 ? "disabled" : ""}>← Previous</button>
                 <span class="muted">Page ${h.shotsPage} / ${totalPages}</span>
                 <button class="btn btn-sm" id="hist-shots-next" ${h.shotsPage >= totalPages ? "disabled" : ""}>Next →</button>
               </div>`
            : ""
        }
      `;
    }

    container.innerHTML = html;

    // Bind History events
    const backRuns = $("hist-back-runs");
    if (backRuns) backRuns.addEventListener("click", () => { h.selectedRun = null; h.selectedTc = null; renderHistory(); });
    const backTcs = $("hist-back-tcs");
    if (backTcs) backTcs.addEventListener("click", () => { h.selectedTc = null; renderHistory(); });

    const clrAll = $("hist-clear-all");
    if (clrAll) {
      clrAll.addEventListener("click", async () => {
        if (!confirm("Permanently delete all screenshots in your private workspace?")) return;
        try {
          const res = await api("/api/history/screenshots", { method: "DELETE" });
          h.selectedRun = null;
          h.selectedTc = null;
          toast(`Deleted ${res.deleted_files} image(s), freed ${res.freed_mb} MB.`, "success");
          await loadHistoryOverview();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    }

    const allDates = $("hist-all-dates");
    if (allDates) allDates.addEventListener("change", () => { h.allDates = allDates.checked; h.runsPage = 1; renderHistory(); });
    const dt = $("hist-date");
    if (dt) dt.addEventListener("change", () => { h.dateFilter = dt.value; h.runsPage = 1; renderHistory(); });
    const hs = $("hist-search");
    if (hs) hs.addEventListener("input", () => { h.search = hs.value; h.runsPage = 1; renderHistory(); });
    const tcs = $("hist-tc-search");
    if (tcs) tcs.addEventListener("input", () => { h.tcSearch = tcs.value; renderHistory(); });
    const fo = $("hist-fail-only");
    if (fo) fo.addEventListener("change", () => { h.failuresOnly = fo.checked; h.shotsPage = 1; renderHistory(); });
    const fp = $("hist-full-png");
    if (fp) fp.addEventListener("change", () => { h.fullPng = fp.checked; renderHistory(); });

    const rp = $("hist-runs-prev"); if (rp) rp.addEventListener("click", () => { h.runsPage--; renderHistory(); });
    const rn = $("hist-runs-next"); if (rn) rn.addEventListener("click", () => { h.runsPage++; renderHistory(); });
    const sp = $("hist-shots-prev"); if (sp) sp.addEventListener("click", () => { h.shotsPage--; renderHistory(); });
    const sn = $("hist-shots-next"); if (sn) sn.addEventListener("click", () => { h.shotsPage++; renderHistory(); });

    container.querySelectorAll("[data-open-run]").forEach((b) =>
      b.addEventListener("click", () => openHistoryRun(b.dataset.openRun))
    );
    container.querySelectorAll("[data-del-run]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm(`Delete run ${b.dataset.delRun}?`)) return;
        try {
          await api(`/api/history/runs/${encodeURIComponent(b.dataset.delRun)}`, { method: "DELETE" });
          toast(`Deleted ${b.dataset.delRun}`, "info");
          await loadHistoryOverview();
        } catch (err) {
          toast(err.message, "error");
        }
      })
    );
    container.querySelectorAll("[data-open-tc]").forEach((b) =>
      b.addEventListener("click", () => openHistoryTc(h.selectedRun, b.dataset.openTc))
    );
    container.querySelectorAll("[data-toggle-expander]").forEach((hd) =>
      hd.addEventListener("click", () => hd.parentElement.classList.toggle("open"))
    );
    container.querySelectorAll("[data-zoom]").forEach((img) =>
      img.addEventListener("click", () => openLightbox(img.dataset.zoom))
    );
  }

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });
    $("btn-history-refresh").addEventListener("click", loadHistoryOverview);
    $("lightbox-close").addEventListener("click", closeLightbox);
    $("lightbox").addEventListener("click", (e) => {
      if (e.target === $("lightbox")) closeLightbox();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeLightbox();
    });

    setupUpload();
    loadInitialState();
  });
})();
