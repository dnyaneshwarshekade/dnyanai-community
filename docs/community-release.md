# Community release proof of concept and action plan

## Decision and boundary

Publish a clean source tree with independent Git history. The release unit is the application source and its configuration API. An installation belongs to its operator. A contributor must never need another operator’s account or data to build, sign in, change local settings or run the tests.

The exported tree contains the Next.js dashboard, Python backend and bridge, optional Brain source, dependency manifests, tests and documentation. It excludes historical Git objects, service environments, customer rules, deployment scripts, external runner definitions, chat exports, screenshots, database snapshots, machine credentials and production build stamps. The public mark replaces installation-specific imagery. Infrastructure diagnostics return an explicit disabled result.

## Blockers and implemented controls

| Initial obstacle | Change in 0.1.0 | Evidence or residual risk |
|---|---|---|
| An existing server layout was assumed | A launcher resolves the checkout and builds the dashboard in place. A dedicated profile becomes the application home. | Test the launcher under a non-default port and disposable profile. Host tools can still be reachable through PATH. |
| A new owner could lack credentials or inherit a fixed user | Generate independent local credentials. There is no default GitHub owner. Optional OAuth requires a configured login, positive numeric ID and matching allowlist entry. | Unit tests cover missing, malformed and mismatched pins. End-to-end OAuth is deferred. |
| First run required JSON editing and a service manager | Setup exposes a small authenticated form. It validates a real project directory, trigger words, time zone and 1–20 simultaneous tasks. | The smoke test confirms persistence across restarts without systemd. |
| Config saves could overwrite concurrent edits | A revision is checked before saving. The store rechecks the original configuration under a filesystem lock, backs up the previous version and writes atomically. | Stale submissions return HTTP 409. Reload and review before retrying. |
| Full configuration contains secrets | The setup endpoints return selected fields and executable presence only. Updates reject unrecognized fields. | The advanced admin editor still has broader access. Store secrets outside ordinary config. |
| Startup could enable real automation | No approved senders, low-privilege default role, explicit triggers, one task, Brain off and Autopilot off. Setup skips scheduled workers and hides operational API routes. | Full dashboard mode runs local monitors. Dry-run messaging does not disable every administrative action. |
| Host or account details could escape in source | Export selected paths into an independent repository. Remove host-specific mappings, replace personal URLs, disable private diagnostics and retain third-party notices. | Scan the complete staged content again for every release. Review generated bundles separately if distributing them. |
| No reusable public API | The Python wheel exposes create_config, validate_config and mask_config. | mask_config masks the webhook field only. It is not a general secret scrubber. |

## Reproduce the proof

Run from a fresh checkout on Linux with uv and Node.js 22.

```bash
./start build
./start test
(cd admin/web && npm test)
.venv/bin/python scripts/smoke.py
python3 scripts/check_source.py
uv build --wheel dnyanai-v2/backend
```

The smoke test uses a temporary profile and a free loopback port. It checks the exported page, anonymous denial, authenticated setup, absence of the operational state endpoint in setup, a settings update, sign-out and a second launch with the same profile. In dashboard mode it confirms a working state response and the saved trigger. It terminates both processes and discards the temporary profile. The React test exercises the form with a mocked transport. A real browser accessibility pass remains open.

**Initial validation** used Linux ARM64, Python 3.12 and Node.js 22. The web production build, type check, guided-form test, five backend tests, both smoke modes and an isolated wheel import passed. The source checks are a first line of review. They do not establish that the software is free of vulnerabilities.

## Release plan

| Priority | Work and ownership | Completion criterion |
|---|---|---|
| P0 · every export | Maintainer reviews the exact Git tree, author identity, history, third-party notices and scanner findings. Never mirror an operational repository. | Independent history, expected paths only, no unresolved credential findings, clean-clone build and smoke tests. |
| P0 · before shared access | Security maintainer reviews origin and proxy handling, account recovery, session invalidation, route authorization and tool permissions. Separate system controls from the local preview. | Negative tests reject forged forwarding headers, unauthenticated writes and unauthorized operations. Review recorded before network exposure. |
| P1 · installation | Packaging maintainer adds locked Python dependencies, checksums, upgrade migrations, an uninstall command that preserves user work, and clean Linux x86-64 runs. | Fresh install, second run, upgrade, failed upgrade and rollback pass on both supported architectures. |
| P1 · integration setup | UI and API maintainers add provider selection, credential references, connection tests, scope descriptions, disconnect and revocation. Hide unavailable panels using server capabilities. | Users can connect a disposable provider without JSON editing. No secret appears in a GET response or browser storage. Disconnection stops all related work. |
| P1 · bridge | Messaging maintainer adds guided pairing and verified webhook delivery with an explicit sender list, permissions preview and a test recipient. | A simulated message succeeds, unauthorized senders are rejected and live sending requires an explicit switch. |
| P1 · Brain | Memory maintainer provides an isolated Redis Search profile, token provisioning, source consent, deletion and retention controls. Require scoped grants and independent retrieval tests. | Two synthetic owners cannot recall one another’s records. Disabling a source removes access before the next query. No ingestion before opt-in. |
| P2 · portability | Operations maintainer supplies generic deployment examples, optional n8n adapters and documented backup and restore contracts. | Restore a synthetic installation to a second host, verify usable records and prove no external action fires during recovery. |
| P2 · public packages | Library maintainer namespaces internal modules, adds API compatibility tests, builds an SBOM and signs versioned artifacts. | Clean install from a reviewed wheel, published hashes, documented breaking changes and prior-version recovery. |

## Configuration lifecycle

Automatic setup may choose a local workspace, generate random secrets, detect tools and start an explicitly requested loopback process. Only the operator can authorize external accounts, select data sources, grant message recipients, approve privileged actions or choose external storage. Future setup adapters should expose detected, configured, verified and enabled as distinct states. An executable on PATH never proves authorization.

On a failed setup, leave existing files intact and report the failing field. Stop both modes before restoring a profile. Keep an encrypted copy of the profile and workspace before upgrades. For a code rollback, check out the prior reviewed revision, rebuild the UI and validate a copy of the profile before switching back. Automatic database downgrade is outside this preview.
