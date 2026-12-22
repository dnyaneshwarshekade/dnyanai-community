"""Initialize local configuration without starting external integrations."""
import argparse
import os
from pathlib import Path

from app.config import ConfigStore, load_backend_config
from dnyanai import create_config, validate_config
from app.security.auth import AuthManager


def initialize(workspace: Path):
    cfg = load_backend_config()
    store = ConfigStore(cfg)
    cfg.config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    if cfg.config_path.is_symlink() or (cfg.config_path.exists() and cfg.config_path.stat().st_mode & 0o077):
        raise ValueError("Use a private config.json file with mode 0600")
    if not cfg.config_path.exists():
        workspace = workspace.resolve()
        workspace.mkdir(parents=True, exist_ok=True)
        store.save(create_config(workspace), expected={})
    elif validate_config(store.read()):
        raise ValueError("Existing configuration is invalid. No changes made.")
    auth = AuthManager(config_dir=cfg.config_dir, state_dir=cfg.state_dir, auth_path=cfg.auth_path)
    if auth.token_path.is_symlink() or not auth.token() or auth.token_path.stat().st_mode & 0o077:
        raise ValueError("Check admin.token contents and permissions (0600, regular file)")
    return cfg


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path.home() / "dnyan-workspace")
    parser.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        cfg = initialize(args.workspace)
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Setup stopped: {exc}") from exc
    print(f"Configuration: {cfg.config_path}\nRead your sign-in token locally from {cfg.config_dir / 'admin.token'}")
    if args.serve:
        import uvicorn

        if not (cfg.web_out_dir / "index.html").is_file():
            raise SystemExit("Build admin/web first or set DNYANADMIN_PUBLIC_DIR to the dashboard export")
        os.environ["DNYANAI_SETUP_ONLY"] = "1"
        os.environ["DNYANAI_STANDALONE_BRIDGE"] = "0"
        print(f"Setup only: http://127.0.0.1:{cfg.port}", flush=True)
        uvicorn.run("app.main:app", host="127.0.0.1", port=cfg.port, proxy_headers=False)


if __name__ == "__main__":
    main()
