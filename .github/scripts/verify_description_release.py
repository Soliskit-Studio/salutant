"""Verify the trusted-base copy against the immutable Byline release."""

import json
import re
import urllib.request
from pathlib import Path

SOURCE_REPO = "Soliskit-Studio/byline"
FILES = {
    ".github/pull_request_template.md": "pull_request_template.md",
    ".github/scripts/check_pr_description.py": "check_pr_description.py",
    ".github/scripts/run_check.py": "run_check.py",
    ".github/scripts/verify_description_release.py": "verify_description_release.py",
}


def verify(repo, commit, read_local, read_upstream):
    if repo == SOURCE_REPO:
        if commit is not None:
            raise ValueError("The canonical repository cannot pin another release.")
        return
    if not isinstance(commit, str) or re.fullmatch(r"[0-9a-f]{40}", commit) is None:
        raise ValueError("Description policy needs an exact Byline commit.")
    for source, local in FILES.items():
        if read_local(local) != read_upstream(commit, source):
            raise ValueError(
                "Trusted description copy differs from pinned Byline: " + source
            )


def main(repo):
    config = json.loads(Path("description-policy.json").read_text(encoding="utf-8"))

    def upstream(commit, source):
        # Public source only. Never forward the repository's credential.
        url = f"https://raw.githubusercontent.com/{SOURCE_REPO}/{commit}/{source}"
        with urllib.request.urlopen(url, timeout=15) as response:
            return response.read(131_073)

    verify(repo, config["source_commit"], lambda p: Path(p).read_bytes(), upstream)
