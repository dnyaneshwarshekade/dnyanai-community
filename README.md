# DnyanAI Community

An MIT-licensed local dashboard and Python toolkit for planning AI-assisted work. The source includes a FastAPI gateway, a React dashboard, a messaging bridge and an optional memory service called Brain.

**0.1.0 is a single-user developer preview.** Start with an empty profile and try the UI without linking a phone, buying API credits or running a database. Use a dedicated, unprivileged Linux account. Keep the dashboard on loopback. The full dashboard includes administrative controls and can run local tools with your permissions.

## Run locally

Install Git, Bash, [uv](https://docs.astral.sh/uv/), Node.js 22 and npm. The first build downloads Python 3.12 if necessary, installs dependencies and compiles the web app. Internet access is needed for that step.

```bash
git clone https://github.com/dnyaneshwarshekade/dnyanai-community.git
cd dnyanai-community
./start
```

1. Visit http://127.0.0.1:8790 on the same machine. In a second terminal in this directory, run `./start token` and paste the token into the sign-in form. Keep it private.
2. Select your project folder, trigger words, time zone and concurrency limit. Save the form. An empty workspace is created for you by default. Tool detection checks executable availability only.
3. Stop setup with Ctrl+C. Run `./start dashboard` and refresh the page. Sign in again if prompted. The dashboard uses a local dry-run bridge. Guided settings are available under Config.
4. Stop the server with Ctrl+C. Reopen with `./start dashboard`. Run `./start build` after a UI update.

Use `DNYAN_PORT=8990 ./start` to change the port. Export `DNYAN_DATA` as an absolute path to a dedicated empty directory to change the profile for every command, including token lookup. The default is `~/.local/share/dnyanai-community`. Keep this directory outside your checkout. It holds private configuration, credentials, backups, history and the initial workspace. Back up that workspace before removing a profile.

## What works out of the box

| Capability | Local behavior |
|---|---|
| Setup | Creates a token, a separate webhook secret, workspace and validated configuration. Repeated initialization preserves existing values. |
| Dashboard | Serves a static build and local API. Admin-only setup uses a limited route set. The full dashboard starts local background monitors. |
| [Asana](docs/asana.md) | Optional local account and field mappings. No project is preconfigured. |
| Providers, WhatsApp and T3 | Disconnected by default. No accounts, sessions, API keys, senders or model subscriptions are provided. |
| Brain | Optional source in `dnyanai-v2/brain`. Requires its own environment, Redis Search, model files and service credentials. Scheduled ingestion is off by default. |
| Integrations | Backup, n8n, CI, service controls and remote diagnostics require separate infrastructure or adapters. Some panels can report unavailable. |

The launcher gives the application a separate home and clears inherited service settings. This is not an operating-system sandbox. Do not expose it through a proxy, use a privileged account or point it at existing operational state. The advanced JSON editor and service restart controls are intended for managed installations. Prefer guided settings in the preview.

## Python library

From the repository root, install the backend in a dedicated virtual environment. The library does not require Node.js.

```bash
uv venv --python 3.12
uv pip install ./dnyanai-v2/backend
.venv/bin/python -c 'from dnyanai import create_config, validate_config; print(validate_config(create_config(".")))'
```

An empty list means validation passed. The returned config contains a newly generated secret. Never log it. Importing the configuration helpers does not start a server. The distribution also includes an internal Python package called `app`, so isolate it from other applications.

See the [proof of concept and roadmap](docs/community-release.md), [contribution guide](CONTRIBUTING.md), [security guidance](SECURITY.md) and [MIT license](LICENSE). Bundled ThreeUI shader code retains its [original notice](admin/web/components/fx/THREEUI-LICENSE.txt). Dependencies and optional external services have their own terms.
