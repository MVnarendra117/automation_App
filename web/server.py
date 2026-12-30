"""
FastAPI multi-user web server wrapping the existing PAW Automation core engine
WITHOUT modifying any core logic.

Features:
- Per-browser private workspace via HttpOnly session cookie (no cross-user peeking).
- Global concurrency queue (MAX_CONCURRENT_RUNS) so multiple testers never crash Railway.
- Remote-safe Stop / Cancel button bound to each run's own stop_event (never 127.0.0.1).
- Live WebSocket log/progress streaming + compressed cached thumbnail serving (Pillow).
- Full feature parity with the 6-tab Streamlit UI (Upload -> Review -> Run -> Results -> Logs -> History).
"""
from __future__ import annotations

import asyncio
import datetime
import io
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import (
    FastAPI,
    File,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from core.excel_source import ExcelSource
from core.history_manager import (
    clear_screenshots_storage,
    delete_run_folder,
    get_test_case_folders,
    get_test_case_screenshots,
    load_history_overview,
)
from core.interpreter import (
    clear_overrides,
    insert_step_in_test_case,
    interpret_test_case,
    move_step_in_test_case,
    renumber_steps,
    save_override,
)
from core.models import ActionType, Step, TestCase, TestCaseResult
from core.orchestrator import load_profile, run_test_suite
from reporting.report_writer import (
    create_screenshots_zip,
    write_back_to_original,
    write_diagnostic_report,
)

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

COOKIE_NAME = "paw_sid"
SID_RE = re.compile(r"^[a-f0-9]{32}$")
MAX_CONCURRENT_RUNS = max(1, int(os.getenv("MAX_CONCURRENT_RUNS", "2")))
STATIC_DIR = Path(__file__).resolve().parent / "static"

if Path("/app/data").exists():
    DATA_ROOT = Path("/app/data")
else:
    DATA_ROOT = ROOT_DIR / "data"
SESSIONS_ROOT = DATA_ROOT / "sessions"
SESSIONS_ROOT.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _safe_sid(raw: str | None) -> str | None:
    if raw and SID_RE.match(raw):
        return raw
    return None


def _session_dir(sid: str) -> Path:
    d = SESSIONS_ROOT / sid
    (d / "uploads").mkdir(parents=True, exist_ok=True)
    (d / "screenshots").mkdir(parents=True, exist_ok=True)
    (d / "logs").mkdir(parents=True, exist_ok=True)
    (d / "exports").mkdir(parents=True, exist_ok=True)
    return d


def _is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _is_unresolved_step(step: Step) -> bool:
    if step.substeps:
        return any(sub.action_type == ActionType.UNKNOWN for sub in step.substeps)
    return step.action_type == ActionType.UNKNOWN


def _serialize_step(step: Step) -> dict[str, Any]:
    return {
        "uid": getattr(step, "_web_uid", None) or _ensure_uid(step),
        "step_no": step.step_no,
        "action_type": step.action_type.value if isinstance(step.action_type, ActionType) else str(step.action_type),
        "target": step.target or "",
        "value": step.value or "",
        "verify_process": step.verify_process or "",
        "raw_text": step.raw_text or "",
        "expected_result_text": step.expected_result_text or "",
        "interpretation_confidence": step.interpretation_confidence,
        "interpretation_source": step.interpretation_source,
        "unresolved": _is_unresolved_step(step),
        "substeps": [_serialize_step(sub) for sub in (step.substeps or [])],
    }


def _ensure_uid(obj: Any) -> str:
    uid = getattr(obj, "_web_uid", None)
    if not uid:
        uid = uuid.uuid4().hex[:12]
        setattr(obj, "_web_uid", uid)
    return uid


def _serialize_tc(tc: TestCase, selected: bool) -> dict[str, Any]:
    unresolved_count = sum(1 for s in tc.steps if _is_unresolved_step(s))
    return {
        "uid": _ensure_uid(tc),
        "name": tc.name,
        "client": tc.client or "",
        "description": tc.description or "",
        "prerequisite": tc.prerequisite or "",
        "selected": selected,
        "step_count": len(tc.steps),
        "unresolved_count": unresolved_count,
        "has_unresolved": unresolved_count > 0,
        "steps": [_serialize_step(s) for s in tc.steps],
    }


def _serialize_result(res: TestCaseResult, session_root: Path) -> dict[str, Any]:
    def _rel(p: str | None) -> str | None:
        if not p:
            return None
        fp = Path(p)
        if not fp.exists():
            return None
        if _is_within(fp, session_root):
            return str(fp.resolve().relative_to(session_root.resolve())).replace("\\", "/")
        return None

    steps = []
    for sr in res.step_results:
        steps.append(
            {
                "step_no": sr.step_no,
                "action_type": sr.action_type,
                "status": sr.status,
                "detail": sr.detail or "",
                "locator_tier_used": sr.locator_tier_used or "",
                "raw_text": sr.raw_text or "",
                "target": sr.target or "",
                "value": sr.value or "",
                "screenshot_rel": _rel(sr.screenshot_path),
            }
        )

    shots = []
    for sp in (res.screenshots or []):
        rel = _rel(sp)
        if rel:
            shots.append({"name": os.path.basename(sp), "rel": rel})

    return {
        "test_case": res.test_case,
        "client": res.client,
        "status": res.status,
        "error": res.error or "",
        "duration_seconds": res.duration_seconds,
        "screenshot_rel": _rel(res.screenshot_path),
        "screenshots": shots,
        "step_results": steps,
        "logs": list(res.logs or []),
        "log_file_rel": _rel(res.log_file_path),
    }


def _make_jpeg_thumb(img_path: Path, max_width: int = 760) -> tuple[bytes, str]:
    try:
        from PIL import Image

        with Image.open(img_path) as im:
            im.thumbnail((max_width, max_width))
            if im.mode != "RGB":
                im = im.convert("RGB")
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=80, optimize=True)
            return buf.getvalue(), "image/jpeg"
    except Exception:
        return img_path.read_bytes(), "image/png"


# ---------------------------------------------------------------------------
# Per-Session & Run Queue Management
# ---------------------------------------------------------------------------


@dataclass
class RunJob:
    run_id: str
    session_id: str
    app_profile: str
    excel_path: str
    excel_name: str
    base_url: str
    username: str
    password: str  # Held strictly in memory for the run, cleared right after completion
    show_browser: bool
    browser_channel: str
    process_timeout_minutes: int
    test_cases: list[TestCase]
    screenshot_dir: str
    log_file_path: str
    status: str = "queued"  # queued | running | completed | stopped | error
    stop_event: threading.Event = field(default_factory=threading.Event)
    stop_requested: bool = False
    error: str | None = None
    total: int = 0
    completed: int = 0
    last_case: str = ""
    last_status: str = ""
    logs: list[str] = field(default_factory=list)
    results: list[TestCaseResult] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    def add_log(self, msg: str, secret_pw: str = "") -> None:
        safe_msg = (
            msg.replace(secret_pw, "***")
            if secret_pw and len(secret_pw) >= 3 and secret_pw in msg
            else msg
        )
        line = f"[{datetime.datetime.now().strftime('%H:%M:%S')}] {safe_msg}"
        with self.lock:
            self.logs.append(line)
        try:
            with open(self.log_file_path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass

    def snapshot(self, session_root: Path, queue_pos: int | None = None, include_results: bool = False) -> dict[str, Any]:
        with self.lock:
            data: dict[str, Any] = {
                "run_id": self.run_id,
                "status": self.status,
                "stop_requested": self.stop_requested,
                "error": self.error,
                "total": self.total,
                "completed": self.completed,
                "last_case": self.last_case,
                "last_status": self.last_status,
                "log_count": len(self.logs),
                "logs": list(self.logs),
                "queue_position": queue_pos,
                "created_at": self.created_at,
                "started_at": self.started_at,
                "finished_at": self.finished_at,
                "has_results": len(self.results) > 0,
            }
            if include_results:
                data["results"] = [_serialize_result(r, session_root) for r in self.results]
            return data


@dataclass
class UserSession:
    sid: str
    app_profile: str
    root: Path
    excel_path: str | None = None
    excel_name: str | None = None
    test_cases: list[TestCase] = field(default_factory=list)
    selected_uids: set[str] = field(default_factory=set)
    active_run_id: str | None = None
    last_run_id: str | None = None
    runs: dict[str, RunJob] = field(default_factory=dict)
    last_seen: float = field(default_factory=time.time)
    lock: threading.RLock = field(default_factory=threading.RLock)


class RunOrchestrator:
    def __init__(self, max_concurrent: int = 2) -> None:
        self.max_concurrent = max_concurrent
        self._lock = threading.Lock()
        self._sessions: dict[str, UserSession] = {}
        self._queue: deque[RunJob] = deque()
        self._active: dict[str, RunJob] = {}
        self._wakeup = threading.Event()
        self._dispatcher = threading.Thread(target=self._dispatch_loop, daemon=True)
        self._dispatcher.start()

    def get_session(self, sid: str) -> UserSession:
        with self._lock:
            sess = self._sessions.get(sid)
            if sess is None:
                root = _session_dir(sid)
                sess = UserSession(
                    sid=sid,
                    app_profile=f"sess_{sid}",
                    root=root,
                )
                self._sessions[sid] = sess
            sess.last_seen = time.time()
            return sess

    def server_capacity(self) -> dict[str, int]:
        with self._lock:
            return {
                "active": len(self._active),
                "queued": len(self._queue),
                "max_concurrent": self.max_concurrent,
            }

    def queue_position(self, run_id: str) -> int | None:
        with self._lock:
            for idx, job in enumerate(self._queue, start=1):
                if job.run_id == run_id:
                    return idx
            return None

    def enqueue(self, sess: UserSession, job: RunJob) -> int | None:
        with sess.lock:
            sess.runs[job.run_id] = job
            sess.active_run_id = job.run_id
            sess.last_run_id = job.run_id
        with self._lock:
            self._queue.append(job)
            pos = len(self._queue)
            if len(self._active) < self.max_concurrent:
                pos = None
        if pos is not None:
            job.add_log(f"⏳ Server busy ({self.max_concurrent} active runs). Queued at position #{pos}.")
        self._wakeup.set()
        return pos

    def request_stop(self, job: RunJob) -> str:
        with job.lock:
            if job.status not in ("queued", "running"):
                return job.status
            job.stop_requested = True
            job.stop_event.set()
            was_queued = job.status == "queued"

        if was_queued:
            with self._lock:
                self._queue = deque(j for j in self._queue if j.run_id != job.run_id)
            with job.lock:
                job.status = "stopped"
                job.finished_at = time.time()
                job.password = ""
            job.add_log("🛑 Cancelled while waiting in queue.")
            sess = self.get_session(job.session_id)
            with sess.lock:
                if sess.active_run_id == job.run_id:
                    sess.active_run_id = None
            return "stopped"

        job.add_log("🛑 Stop requested by user — halting after current action...", job.password)
        return "stopping"

    def _dispatch_loop(self) -> None:
        while True:
            self._wakeup.wait(timeout=0.5)
            self._wakeup.clear()
            while True:
                job_to_start: RunJob | None = None
                with self._lock:
                    if len(self._active) >= self.max_concurrent or not self._queue:
                        break
                    job_to_start = self._queue.popleft()
                    if job_to_start.stop_event.is_set():
                        job_to_start.status = "stopped"
                        job_to_start.finished_at = time.time()
                        job_to_start.password = ""
                        continue
                    job_to_start.status = "running"
                    job_to_start.started_at = time.time()
                    self._active[job_to_start.run_id] = job_to_start

                if job_to_start is not None:
                    t = threading.Thread(target=self._run_worker, args=(job_to_start,), daemon=True)
                    t.start()

    def _run_worker(self, job: RunJob) -> None:
        pw = job.password
        job.add_log("Ready to execute test suite.", pw)

        def on_log(msg: str) -> None:
            job.add_log(msg, pw)

        def on_progress(tc_name: str, status: str) -> None:
            with job.lock:
                job.completed += 1
                job.last_case = tc_name
                job.last_status = status

        def is_stop() -> bool:
            return job.stop_event.is_set()

        try:
            res = run_test_suite(
                excel_path=job.excel_path,
                app_profile=job.app_profile,
                base_url=job.base_url,
                username=job.username,
                password=pw,
                show_browser=job.show_browser,
                screenshot_dir=job.screenshot_dir,
                on_progress=on_progress,
                auth_timeout_seconds=60,
                process_timeout_minutes=job.process_timeout_minutes,
                test_cases=job.test_cases,
                on_log=on_log,
                browser_channel=job.browser_channel,
                stop_checker=is_stop,
            )
            with job.lock:
                job.results = res
                if job.stop_event.is_set():
                    job.status = "stopped"
                else:
                    job.status = "completed"
        except Exception as exc:
            err_msg = str(exc).replace(pw, "***") if pw and len(pw) >= 3 else str(exc)
            with job.lock:
                job.error = err_msg
                job.status = "error"
            job.add_log(f"Execution error: {err_msg}", pw)
        finally:
            with job.lock:
                job.password = ""  # Never retain credentials in memory after run
                job.finished_at = time.time()
            with self._lock:
                self._active.pop(job.run_id, None)
            sess = self.get_session(job.session_id)
            with sess.lock:
                if sess.active_run_id == job.run_id:
                    sess.active_run_id = None
            self._wakeup.set()


orchestrator = RunOrchestrator(max_concurrent=MAX_CONCURRENT_RUNS)

# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------

app = FastAPI(title="PAW Automation Studio")


@app.middleware("http")
async def ensure_session_cookie(request: Request, call_next):
    sid = _safe_sid(request.cookies.get(COOKIE_NAME))
    created = False
    if not sid:
        sid = uuid.uuid4().hex
        created = True
    request.state.sid = sid
    response: Response = await call_next(request)
    if created:
        response.set_cookie(
            key=COOKIE_NAME,
            value=sid,
            httponly=True,
            samesite="lax",
            max_age=60 * 60 * 24 * 30,
        )
    return response


def _get_req_session(request: Request) -> UserSession:
    return orchestrator.get_session(request.state.sid)


def _find_tc(sess: UserSession, tc_uid: str) -> tuple[int, TestCase]:
    for idx, tc in enumerate(sess.test_cases):
        if _ensure_uid(tc) == tc_uid:
            return idx, tc
    raise HTTPException(status_code=404, detail="Test case not found")


def _find_step_or_sub(tc: TestCase, step_uid: str) -> tuple[Step | None, int, Step, bool]:
    """Returns (parent_step_or_None, index_in_list, step_obj, is_substep)."""
    for idx, s in enumerate(tc.steps):
        if _ensure_uid(s) == step_uid:
            return None, idx, s, False
        for sub_idx, sub in enumerate(s.substeps or []):
            if _ensure_uid(sub) == step_uid:
                return s, sub_idx, sub, True
    raise HTTPException(status_code=404, detail="Step not found")


def _require_run(sess: UserSession, run_id: str) -> RunJob:
    with sess.lock:
        job = sess.runs.get(run_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Run not found in your workspace")
    return job


# ---------------------------------------------------------------------------
# Health & Bootstrap
# ---------------------------------------------------------------------------


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/state")
def get_state(request: Request):
    sess = _get_req_session(request)
    with sess.lock:
        cases = [_serialize_tc(tc, _ensure_uid(tc) in sess.selected_uids) for tc in sess.test_cases]
        active_id = sess.active_run_id
        last_id = sess.last_run_id
        active_run = None
        if active_id and active_id in sess.runs:
            job = sess.runs[active_id]
            active_run = job.snapshot(sess.root, queue_pos=orchestrator.queue_position(job.run_id))
        last_results = None
        if last_id and last_id in sess.runs:
            job = sess.runs[last_id]
            if job.status in ("completed", "stopped", "error"):
                last_results = job.snapshot(sess.root, include_results=True)
        excel_name = sess.excel_name

    return {
        "session_tag": sess.sid[:8],
        "is_windows": sys.platform == "win32",
        "server_capacity": orchestrator.server_capacity(),
        "action_types": [a.value for a in ActionType],
        "excel_name": excel_name,
        "test_cases": cases,
        "active_run": active_run,
        "last_run": last_results,
    }


# ---------------------------------------------------------------------------
# Upload & Review Endpoints
# ---------------------------------------------------------------------------


@app.post("/api/upload")
async def upload_workbook(request: Request, file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".xlsx"):
        raise HTTPException(status_code=400, detail="Please upload a valid .xlsx Excel workbook.")

    sess = _get_req_session(request)
    content = await file.read()
    safe_name = re.sub(r"[^a-zA-Z0-9._-]", "_", os.path.basename(file.filename)) or "workbook.xlsx"
    upload_path = sess.root / "uploads" / f"{uuid.uuid4().hex[:8]}_{safe_name}"
    upload_path.write_bytes(content)

    # Clear ONLY this session's overrides (leaves every other user untouched)
    clear_overrides(sess.app_profile)

    try:
        source = ExcelSource(str(upload_path))
        cases = source.load_test_cases()
        for tc in cases:
            _ensure_uid(tc)
            interpret_test_case(tc, sess.app_profile)
            for s in tc.steps:
                _ensure_uid(s)
                for sub in s.substeps or []:
                    _ensure_uid(sub)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to parse workbook: {exc}")

    with sess.lock:
        sess.excel_path = str(upload_path)
        sess.excel_name = file.filename
        sess.test_cases = cases
        sess.selected_uids = {_ensure_uid(tc) for tc in cases}

    return {
        "excel_name": file.filename,
        "test_cases": [_serialize_tc(tc, True) for tc in cases],
    }


class SelectionPayload(BaseModel):
    selected_uids: list[str]


@app.post("/api/review/selection")
def update_selection(request: Request, payload: SelectionPayload):
    sess = _get_req_session(request)
    with sess.lock:
        valid = {_ensure_uid(tc) for tc in sess.test_cases}
        sess.selected_uids = set(payload.selected_uids) & valid
    return {"selected_count": len(sess.selected_uids)}


class StepUpdatePayload(BaseModel):
    action_type: str
    target: str = ""
    value: str = ""
    save_as_override: bool = True


@app.put("/api/review/tc/{tc_uid}/step/{step_uid}")
def update_step(request: Request, tc_uid: str, step_uid: str, payload: StepUpdatePayload):
    sess = _get_req_session(request)
    try:
        action = ActionType(payload.action_type)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"Unknown action type: {payload.action_type}")

    with sess.lock:
        _, tc = _find_tc(sess, tc_uid)
        _, _, step, _ = _find_step_or_sub(tc, step_uid)
        step.action_type = action
        step.target = payload.target.strip()
        step.value = payload.value
        step.interpretation_source = "override"
        step.interpretation_confidence = 1.0
        if payload.save_as_override and step.raw_text:
            save_override(sess.app_profile, step.raw_text, action, step.target, step.value)
        return {"test_case": _serialize_tc(tc, _ensure_uid(tc) in sess.selected_uids)}


class AddStepPayload(BaseModel):
    raw_text: str
    position: int | None = None
    action_type: str | None = None
    target: str = ""
    value: str = ""


@app.post("/api/review/tc/{tc_uid}/step")
def add_step(request: Request, tc_uid: str, payload: AddStepPayload):
    if not payload.raw_text.strip():
        raise HTTPException(status_code=400, detail="Step description cannot be empty.")
    sess = _get_req_session(request)
    with sess.lock:
        _, tc = _find_tc(sess, tc_uid)
        new_step = insert_step_in_test_case(
            tc,
            raw_text=payload.raw_text.strip(),
            position_1_based=payload.position,
            app_profile=sess.app_profile,
            action_type=payload.action_type or None,
            target=payload.target,
            value=payload.value,
        )
        _ensure_uid(new_step)
        for sub in new_step.substeps or []:
            _ensure_uid(sub)
        return {"test_case": _serialize_tc(tc, _ensure_uid(tc) in sess.selected_uids)}


class MoveStepPayload(BaseModel):
    direction: int  # -1 or +1


@app.post("/api/review/tc/{tc_uid}/step/{step_uid}/move")
def move_step(request: Request, tc_uid: str, step_uid: str, payload: MoveStepPayload):
    sess = _get_req_session(request)
    direction = -1 if payload.direction < 0 else 1
    with sess.lock:
        _, tc = _find_tc(sess, tc_uid)
        parent, idx, _, is_sub = _find_step_or_sub(tc, step_uid)
        if not is_sub:
            move_step_in_test_case(tc, idx, direction)
        elif parent is not None:
            new_idx = idx + direction
            if 0 <= new_idx < len(parent.substeps):
                parent.substeps[idx], parent.substeps[new_idx] = parent.substeps[new_idx], parent.substeps[idx]
                renumber_steps(tc)
        return {"test_case": _serialize_tc(tc, _ensure_uid(tc) in sess.selected_uids)}


@app.delete("/api/review/tc/{tc_uid}/step/{step_uid}")
def delete_step(request: Request, tc_uid: str, step_uid: str):
    sess = _get_req_session(request)
    with sess.lock:
        _, tc = _find_tc(sess, tc_uid)
        parent, idx, _, is_sub = _find_step_or_sub(tc, step_uid)
        if not is_sub:
            tc.steps.pop(idx)
        elif parent is not None:
            parent.substeps.pop(idx)
            if not parent.substeps:
                # Remove empty parent compound step if no substeps remain
                for pi, ps in enumerate(tc.steps):
                    if ps is parent:
                        tc.steps.pop(pi)
                        break
        renumber_steps(tc)
        return {"test_case": _serialize_tc(tc, _ensure_uid(tc) in sess.selected_uids)}


@app.delete("/api/review/tc/{tc_uid}")
def delete_tc(request: Request, tc_uid: str):
    sess = _get_req_session(request)
    with sess.lock:
        idx, _ = _find_tc(sess, tc_uid)
        sess.test_cases.pop(idx)
        sess.selected_uids.discard(tc_uid)
        return {"remaining": len(sess.test_cases)}


# ---------------------------------------------------------------------------
# Execution & Remote-Safe Stop Endpoints
# ---------------------------------------------------------------------------


class StartRunPayload(BaseModel):
    base_url: str
    username: str
    password: str = ""
    process_timeout_minutes: int = 200
    browser_channel: str = "chromium"
    show_browser: bool = False
    selected_uids: list[str] | None = None


@app.post("/api/runs")
def start_run(request: Request, payload: StartRunPayload):
    sess = _get_req_session(request)
    if not payload.base_url.strip():
        raise HTTPException(status_code=400, detail="Please enter the target application URL.")
    if not payload.username.strip():
        raise HTTPException(status_code=400, detail="Please enter your username.")

    with sess.lock:
        if sess.active_run_id and sess.active_run_id in sess.runs:
            cur = sess.runs[sess.active_run_id]
            if cur.status in ("queued", "running"):
                raise HTTPException(status_code=409, detail="You already have a test run in progress. Stop it before launching another.")

        if payload.selected_uids is not None:
            valid_uids = {_ensure_uid(tc) for tc in sess.test_cases}
            sess.selected_uids = set(payload.selected_uids) & valid_uids

        selected = [tc for tc in sess.test_cases if _ensure_uid(tc) in sess.selected_uids]
        if not selected:
            raise HTTPException(status_code=400, detail="No test cases selected for execution.")
        unresolved = sum(1 for tc in selected for s in tc.steps if _is_unresolved_step(s))
        if unresolved:
            raise HTTPException(status_code=400, detail=f"{unresolved} step(s) in selected test cases require review before running.")
        if not sess.excel_path:
            raise HTTPException(status_code=400, detail="No uploaded workbook found. Upload and parse a workbook first.")

        # Never try headed mode on headless Linux server
        show_browser = bool(payload.show_browser) if sys.platform == "win32" else False
        channel = payload.browser_channel if payload.browser_channel in ("msedge", "chrome", "chromium") else "chromium"
        if sys.platform != "win32":
            channel = "chromium"

        run_id = datetime.datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + uuid.uuid4().hex[:6]
        log_path = sess.root / "logs" / f"execution_{run_id}.log"

        job = RunJob(
            run_id=run_id,
            session_id=sess.sid,
            app_profile=sess.app_profile,
            excel_path=sess.excel_path,
            excel_name=sess.excel_name or "workbook.xlsx",
            base_url=payload.base_url.strip(),
            username=payload.username.strip(),
            password=payload.password,
            show_browser=show_browser,
            browser_channel=channel,
            process_timeout_minutes=max(1, min(600, int(payload.process_timeout_minutes))),
            test_cases=list(selected),
            screenshot_dir=str(sess.root / "screenshots"),
            log_file_path=str(log_path),
            total=len(selected),
        )

    pos = orchestrator.enqueue(sess, job)
    return {
        "run": job.snapshot(sess.root, queue_pos=pos),
        "server_capacity": orchestrator.server_capacity(),
    }


@app.get("/api/runs/{run_id}")
def get_run(request: Request, run_id: str, include_results: bool = True):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    return {
        "run": job.snapshot(
            sess.root,
            queue_pos=orchestrator.queue_position(run_id),
            include_results=include_results,
        ),
        "server_capacity": orchestrator.server_capacity(),
    }


@app.post("/api/runs/{run_id}/stop")
def stop_run(request: Request, run_id: str):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    state = orchestrator.request_stop(job)
    return {
        "run_id": run_id,
        "result": state,
        "stop_requested": job.stop_requested,
        "status": job.status,
    }


@app.websocket("/ws/runs/{run_id}")
async def ws_run_stream(websocket: WebSocket, run_id: str):
    await websocket.accept()
    sid = _safe_sid(websocket.cookies.get(COOKIE_NAME))
    if not sid:
        await websocket.send_json({"type": "error", "detail": "Missing session"})
        await websocket.close(code=4401)
        return

    sess = orchestrator.get_session(sid)
    with sess.lock:
        job = sess.runs.get(run_id)
    if job is None:
        await websocket.send_json({"type": "error", "detail": "Run not found"})
        await websocket.close(code=4404)
        return

    last_log_idx = 0
    last_state_key = None
    try:
        while True:
            snap = job.snapshot(sess.root, queue_pos=orchestrator.queue_position(run_id))
            new_logs = snap["logs"][last_log_idx:]
            last_log_idx = snap["log_count"]
            state_key = (
                snap["status"],
                snap["completed"],
                snap["queue_position"],
                snap["stop_requested"],
                snap["last_case"],
                snap["last_status"],
            )
            if new_logs or state_key != last_state_key:
                last_state_key = state_key
                await websocket.send_json(
                    {
                        "type": "update",
                        "run_id": run_id,
                        "status": snap["status"],
                        "stop_requested": snap["stop_requested"],
                        "error": snap["error"],
                        "total": snap["total"],
                        "completed": snap["completed"],
                        "last_case": snap["last_case"],
                        "last_status": snap["last_status"],
                        "queue_position": snap["queue_position"],
                        "new_logs": new_logs,
                        "server_capacity": orchestrator.server_capacity(),
                    }
                )
            if snap["status"] in ("completed", "stopped", "error"):
                break
            await asyncio.sleep(0.35)
    except WebSocketDisconnect:
        return
    except Exception:
        return


# ---------------------------------------------------------------------------
# Export Endpoints (Per-Session)
# ---------------------------------------------------------------------------


@app.get("/api/runs/{run_id}/export/writeback")
def export_writeback(request: Request, run_id: str):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    if not job.results:
        raise HTTPException(status_code=400, detail="No results available to export.")
    out_path = sess.root / "exports" / f"Results_Updated_{run_id}.xlsx"
    write_back_to_original(job.excel_path, str(out_path), job.results)
    return FileResponse(
        str(out_path),
        filename=f"Results_Updated_{job.excel_name}",
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@app.get("/api/runs/{run_id}/export/diagnostic")
def export_diagnostic(request: Request, run_id: str):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    if not job.results:
        raise HTTPException(status_code=400, detail="No results available to export.")
    out_path = sess.root / "exports" / f"Results_With_Screenshots_{run_id}.xlsx"
    write_diagnostic_report(job.results, str(out_path))
    return FileResponse(
        str(out_path),
        filename="Results_With_Embedded_Screenshots.xlsx",
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )


@app.get("/api/runs/{run_id}/export/zip")
def export_zip(request: Request, run_id: str):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    if not job.results:
        raise HTTPException(status_code=400, detail="No results available to export.")
    out_path = sess.root / "exports" / f"Screenshots_And_Logs_{run_id}.zip"
    create_screenshots_zip(job.results, str(out_path), log_file_path=job.log_file_path)
    return FileResponse(
        str(out_path),
        filename="All_Test_Screenshots_And_Logs.zip",
        media_type="application/zip",
    )


@app.get("/api/runs/{run_id}/export/log")
def export_run_log(request: Request, run_id: str):
    sess = _get_req_session(request)
    job = _require_run(sess, run_id)
    text = "\n".join(job.logs)
    return StreamingResponse(
        io.BytesIO(text.encode("utf-8")),
        media_type="text/plain; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="execution_{run_id}.log"'},
    )


# ---------------------------------------------------------------------------
# Private Log Explorer Endpoints (for Logs Tab parity)
# ---------------------------------------------------------------------------


@app.get("/api/logs/files")
def list_log_files(request: Request):
    sess = _get_req_session(request)
    logs_dir = sess.root / "logs"
    files = []
    if logs_dir.is_dir():
        for fp in sorted(logs_dir.glob("execution_*.log"), reverse=True):
            fname = fp.name
            m = re.search(r"execution_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})", fname)
            if m:
                d_str = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
                t_str = f"{m.group(4)}:{m.group(5)}:{m.group(6)}"
            else:
                dt = datetime.datetime.fromtimestamp(fp.stat().st_mtime)
                d_str = dt.strftime("%Y-%m-%d")
                t_str = dt.strftime("%H:%M:%S")
            try:
                sz_kb = round(fp.stat().st_size / 1024, 1)
            except OSError:
                sz_kb = 0.0
            files.append(
                {
                    "filename": fname,
                    "label": f"{d_str} at {t_str} ({fname})",
                    "date": d_str,
                    "time": t_str,
                    "size_kb": sz_kb,
                }
            )
    return {"files": files}


@app.get("/api/logs/files/{filename}")
def read_log_file(request: Request, filename: str):
    sess = _get_req_session(request)
    target = (sess.root / "logs" / filename).resolve()
    if not _is_within(target, sess.root / "logs") or not target.is_file():
        raise HTTPException(status_code=404, detail="Log file not found")
    lines = target.read_text(encoding="utf-8", errors="replace").splitlines()
    sz_kb = round(target.stat().st_size / 1024, 1)
    return {"filename": filename, "size_kb": sz_kb, "lines": lines}


@app.get("/api/logs/files/{filename}/download")
def download_log_file(request: Request, filename: str):
    sess = _get_req_session(request)
    target = (sess.root / "logs" / filename).resolve()
    if not _is_within(target, sess.root / "logs") or not target.is_file():
        raise HTTPException(status_code=404, detail="Log file not found")
    return FileResponse(str(target), media_type="text/plain", filename=filename)


# ---------------------------------------------------------------------------
# Private History & File Serving Endpoints
# ---------------------------------------------------------------------------


@app.get("/api/history")
def history_overview(request: Request):
    sess = _get_req_session(request)
    sc_dir = str(sess.root / "screenshots")
    lg_dir = str(sess.root / "logs")
    storage, runs = load_history_overview(sc_dir, lg_dir)
    for r in runs:
        # Expose only safe relative path names (never server absolute paths)
        r.pop("path", None)
        r.pop("log_path", None)
    return {"storage": storage, "runs": runs}


@app.get("/api/history/runs/{run_name}")
def history_run_detail(request: Request, run_name: str):
    sess = _get_req_session(request)
    run_path = (sess.root / "screenshots" / run_name).resolve()
    if not _is_within(run_path, sess.root / "screenshots") or not run_path.is_dir():
        raise HTTPException(status_code=404, detail="Run folder not found")
    tcs = get_test_case_folders(str(run_path))
    for tc in tcs:
        tc.pop("path", None)
    has_log = (run_path / "execution.log").is_file()
    return {"run_name": run_name, "has_log": has_log, "test_cases": tcs}


@app.get("/api/history/runs/{run_name}/log")
def history_run_log(request: Request, run_name: str):
    sess = _get_req_session(request)
    log_path = (sess.root / "screenshots" / run_name / "execution.log").resolve()
    if not _is_within(log_path, sess.root / "screenshots") or not log_path.is_file():
        raise HTTPException(status_code=404, detail="Log not found")
    return FileResponse(str(log_path), media_type="text/plain", filename=f"{run_name}_execution.log")


@app.get("/api/history/runs/{run_name}/tc/{tc_name}")
def history_tc_detail(request: Request, run_name: str, tc_name: str):
    sess = _get_req_session(request)
    tc_path = (sess.root / "screenshots" / run_name / tc_name).resolve()
    if not _is_within(tc_path, sess.root / "screenshots") or not tc_path.is_dir():
        raise HTTPException(status_code=404, detail="Test case folder not found")
    shots = get_test_case_screenshots(str(tc_path))
    out_shots = []
    for s in shots:
        sp = Path(s["path"]).resolve()
        if _is_within(sp, sess.root):
            rel = str(sp.relative_to(sess.root.resolve())).replace("\\", "/")
            out_shots.append(
                {
                    "name": s["name"],
                    "is_failure": s.get("is_failure", False),
                    "size_kb": s.get("size_kb", 0),
                    "rel": rel,
                }
            )
    log_path = tc_path / "test_case.log"
    log_text = ""
    if log_path.is_file():
        try:
            log_text = log_path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            pass
    return {
        "run_name": run_name,
        "tc_name": tc_name,
        "screenshots": out_shots,
        "has_log": log_path.is_file(),
        "log_text": log_text,
    }


@app.delete("/api/history/runs/{run_name}")
def history_delete_run(request: Request, run_name: str):
    sess = _get_req_session(request)
    run_path = (sess.root / "screenshots" / run_name).resolve()
    if not _is_within(run_path, sess.root / "screenshots") or not run_path.is_dir():
        raise HTTPException(status_code=404, detail="Run folder not found")
    delete_run_folder(str(run_path), logs_dir=str(sess.root / "logs"))
    return {"deleted": run_name}


@app.delete("/api/history/screenshots")
def history_clear_all(request: Request):
    sess = _get_req_session(request)
    res = clear_screenshots_storage(str(sess.root / "screenshots"))
    return res


@app.get("/api/files/image")
def serve_image(
    request: Request,
    path: str = Query(...),
    full: bool = Query(False),
    w: int = Query(760, ge=200, le=1920),
):
    sess = _get_req_session(request)
    target = (sess.root / path).resolve()
    if not _is_within(target, sess.root) or not target.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    headers = {"Cache-Control": "private, max-age=3600"}
    if full:
        return FileResponse(str(target), media_type="image/png", headers=headers)
    payload, media = _make_jpeg_thumb(target, max_width=w)
    return Response(content=payload, media_type=media, headers=headers)


# ---------------------------------------------------------------------------
# Static Frontend
# ---------------------------------------------------------------------------

if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def index():
    index_file = STATIC_DIR / "index.html"
    if not index_file.is_file():
        return JSONResponse({"error": "Frontend assets missing"}, status_code=500)
    return FileResponse(str(index_file), media_type="text/html")
