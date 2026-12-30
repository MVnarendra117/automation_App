"""
Browser session tracking and immediate termination helper.
Tracks active browser sessions per session_key so concurrent users never
interfere with or terminate each other's browser windows.
"""
import os
import sys
import subprocess
import logging
import threading

logger = logging.getLogger(__name__)

_SESSIONS_LOCK = threading.Lock()
_ACTIVE_SESSIONS: dict[str, dict] = {}


def register_active_browser(
    desktop_pid: int | None = None,
    user_dir: str | None = None,
    port: int = 9222,
    browser_channel: str = "msedge",
    session_key: str = "default",
) -> None:
    """Registers the active browser session details for session_key so it can be terminated on demand."""
    with _SESSIONS_LOCK:
        _ACTIVE_SESSIONS[session_key] = {
            "desktop_pid": desktop_pid,
            "user_dir": user_dir,
            "port": port,
            "browser_channel": browser_channel,
        }
    logger.info(
        "Registered active browser session [%s] (PID: %s, user_dir: %s)",
        session_key, desktop_pid, user_dir,
    )


def get_active_browser_info(session_key: str = "default") -> dict:
    with _SESSIONS_LOCK:
        info = _ACTIVE_SESSIONS.get(session_key)
        return dict(info) if info else {
            "desktop_pid": None,
            "user_dir": None,
            "port": 9222,
            "browser_channel": "msedge",
        }


def terminate_active_browser(session_key: str = "default") -> None:
    """Immediately kills and closes the open browser window for the given session_key.
    Safe to call from any thread (e.g. Stop button HTTP handler).
    """
    with _SESSIONS_LOCK:
        session = _ACTIVE_SESSIONS.pop(session_key, None)

    if not session:
        return

    pid = session.get("desktop_pid")
    user_dir = session.get("user_dir")
    logger.info("terminate_active_browser called [%s] (PID: %s, user_dir: %s)", session_key, pid, user_dir)

    if sys.platform == "win32":
        if pid:
            try:
                subprocess.run(f"taskkill /F /T /PID {pid}", shell=True, capture_output=True, timeout=5)
            except Exception as e:
                logger.warning("taskkill PID %s failed: %s", pid, e)

        try:
            if user_dir:
                safe_dir = os.path.basename(user_dir)
                if safe_dir:
                    safe_ps = safe_dir.replace("'", "''")
                    cmd = [
                        "powershell", "-NoProfile", "-Command",
                        f"Get-CimInstance Win32_Process | Where-Object {{ ($_.Name -like '*chrome*' -or $_.Name -like '*msedge*') -and $_.CommandLine -like '*{safe_ps}*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force }}"
                    ]
                    subprocess.run(cmd, capture_output=True, timeout=5)
        except Exception as e:
            logger.warning("user_dir process cleanup failed: %s", e)

    if user_dir and os.path.exists(user_dir):
        try:
            import shutil
            shutil.rmtree(user_dir, ignore_errors=True)
        except Exception:
            pass
