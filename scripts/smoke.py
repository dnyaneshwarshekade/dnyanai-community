"""Run after ./start build. Uses a disposable profile and ephemeral loopback port."""
import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import httpx

root = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory() as home:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    for mode in ("setup", "dashboard"):
        env = dict(os.environ, DNYAN_DATA=home, DNYAN_PORT=str(port))
        proc = subprocess.Popen(["./start", mode], cwd=root, env=env)
        try:
            with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=15) as c:
                for _ in range(200):
                    assert proc.poll() is None, f"{mode} exited"
                    try:
                        assert c.get("/").status_code == 200
                        break
                    except httpx.ConnectError:
                        time.sleep(.1)
                else:
                    raise TimeoutError(mode)
                assert c.get("/api/setup").status_code == 401
                token = (Path(home) / ".config/dnyanai/admin.token").read_text().strip()
                c.post("/api/login", json={"token": token}).raise_for_status()
                c.headers["x-dnyanadmin"] = "1"
                assert bool(c.get("/api/me").json().get("setupOnly")) == (mode == "setup")
                data = c.get("/api/setup").json()
                assert token not in str(data)
                if mode == "setup":
                    assert c.get("/api/state").status_code == 404
                    data["path"] = data.pop("projects")["local"]
                    data.pop("tools")
                    data["triggerWords"] = ["example"]
                    c.put("/api/setup", json=data).raise_for_status()
                else:
                    assert data["triggerWords"] == ["example"]
                    state = c.get("/api/state").raise_for_status().json()
                    assert "error" not in state["bridge"]
                c.post("/api/logout").raise_for_status()
                assert c.get("/api/setup").status_code == 401
                print(mode, "passed")
        finally:
            proc.terminate()
            proc.wait(timeout=15)
