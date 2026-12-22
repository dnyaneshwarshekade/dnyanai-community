# Contributing

Use a dedicated local profile and synthetic fixtures. Follow the [release test commands](docs/community-release.md#reproduce-the-proof). Include a regression test and explain configuration changes, data access, migration behavior and rollback in your pull request. Keep external integrations disabled by default.

Stage only reviewed files. Run `python3 scripts/check_source.py` and a dedicated secret scanner on the staged export before publishing. Review every finding. Do not submit real support logs, account identifiers, screenshots of private conversations, environment files, keys or generated builds. Preserve license notices and identify the origin of new assets.
