"""Review the staged file set. Also run a dedicated secret scanner before release."""
import re
import subprocess
from pathlib import Path

root = Path(__file__).resolve().parents[1]
files = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode().strip("\0").split("\0")
bad = []
for name in files:
    path = root / name
    if path.is_symlink() and not path.resolve(strict=True).is_relative_to(root):
        bad.append(name)
        continue
    if name in {".gitignore", "LICENSE", "VERSION", "start"}:
        continue
    if path.suffix not in {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".css", ".md", ".toml",
                           ".txt", ".json", ".sql", ".svg"} or path.name in {
                               "asana-start.json", "config.json", "admin-auth.json", "_build.json", "routing.json"}:
        bad.append(name)
        continue
    content = subprocess.check_output(["git", "show", ":" + name], cwd=root).decode()
    if re.search(r"/home/[a-z][\w.-]+/|/Users/[A-Za-z][\w.-]+/|\d{8,}@(?:g\.us|s\.whatsapp\.net)|"
                 r"-----BEGIN (?:RSA |OPENSSH )?PRIVATE KEY-----|github_pat_[\w]{15,}", content):
        bad.append(name)
if bad:
    raise SystemExit("Review staged files before publishing: " + ", ".join(bad))
print(f"Reviewed {len(files)} paths")
