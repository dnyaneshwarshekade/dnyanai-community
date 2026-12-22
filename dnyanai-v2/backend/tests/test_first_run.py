import json

import pytest
from fastapi.testclient import TestClient

from app.config import ConfigStore, validate_config
from app.main import create_app
from app.security.auth import AuthManager
from app.setup import initialize


@pytest.fixture
def fresh(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    for key in ("BRIDGE_CONFIG", "DNYANADMIN_AUTH", "WA_ADMIN_AUTH", "DNYANADMIN_STATE", "WA_ADMIN_STATE"):
        monkeypatch.delenv(key, raising=False)
    return initialize(tmp_path / "work")


def test_repeated_setup(fresh, tmp_path):
    original = fresh.config_path.read_bytes()
    token = fresh.config_dir / "admin.token"
    secret = token.read_bytes()
    initialize(tmp_path / "other")
    assert fresh.config_path.read_bytes() == original and token.read_bytes() == secret
    assert not (tmp_path / "other").exists()
    for file in (fresh.config_path, token):
        assert file.stat().st_mode & 0o777 == 0o600
    config = ConfigStore(fresh).read()
    assert not validate_config(config) and not config["allowedSenders"]
    assert config["brain"]["mode"] == "off" and not config["autopilot"]["enabled"]
    fresh.config_path.write_text("{}")
    with pytest.raises(ValueError):
        initialize(tmp_path)
    assert fresh.config_path.read_text() == "{}"


def test_setup_surface(fresh):
    store = ConfigStore(fresh)
    before = store.read()
    with TestClient(create_app(config=fresh, setup_only=True)) as client:
        assert client.get("/api/setup").status_code == 401
        token = (fresh.config_dir / "admin.token").read_text().strip()
        assert client.post("/api/login", json={"token": token}).is_success
        assert client.get("/api/me").json()["setupOnly"]
        assert client.get("/api/config").status_code == 404
        assert client.get("/api/state").status_code == 404
        r = client.get("/api/setup")
        assert before["webhookSecret"] not in r.text and token not in r.text
        data = r.json()
        data.pop("tools")
        data["path"] = data.pop("projects")["local"]
        data["timeZone"] = "Europe/London"
        assert client.put("/api/setup", json=data).status_code == 403
        client.headers["x-dnyanadmin"] = "1"
        for bad in ({"autopilot": {}}, {"timeZone": "Invalid"}, {"path": "relative"}, {"maxConcurrent": 0}):
            assert client.put("/api/setup", json=data | bad).status_code in (400, 422)
        assert client.put("/api/setup", json=data).is_success
        assert client.put("/api/setup", json=data).status_code == 409
        assert store.read() == before | {"timeZone": "Europe/London"}
        assert len(store.backups()) == 1


def test_custom_owner_pin(fresh):
    auth = AuthManager(config_dir=fresh.config_dir, state_dir=fresh.state_dir, auth_path=fresh.auth_path)
    cfg = dict(githubOwner=dict(login="Example", id=123), allowedGithubUsers=["example", "other"],
               githubClientId="test", githubClientSecret="test")
    fresh.auth_path.write_text(json.dumps(cfg))
    assert auth.github_enabled() and auth.owner_ok("example", 123)
    assert not auth.owner_ok("other", 123) and not auth.owner_ok("example", 124)
    for invalid in (None, {}, {"id": True, "login": "example"}):
        fresh.auth_path.write_text(json.dumps(cfg | {"githubOwner": invalid}))
        assert not auth.github_enabled() and not auth.owner_ok("example", 123)


def test_profiles_do_not_share_keys(fresh, monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path / "another-profile"))
    other = initialize(tmp_path / "another-project")
    assert ConfigStore(fresh).read()["webhookSecret"] != ConfigStore(other).read()["webhookSecret"]
    assert (fresh.config_dir / "admin.token").read_bytes() != (other.config_dir / "admin.token").read_bytes()


def test_no_preconfigured_owner(fresh):
    auth = AuthManager(config_dir=fresh.config_dir, state_dir=fresh.state_dir, auth_path=fresh.auth_path)
    fresh.auth_path.write_text(json.dumps(dict(allowedGithubUsers=["example"])))
    assert auth.auth_cfg() == {}
    (fresh.config_dir / "admin.token").write_text("")
    with pytest.raises(ValueError):
        initialize(fresh.config_dir)
