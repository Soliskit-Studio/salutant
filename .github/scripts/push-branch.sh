#!/usr/bin/env bash
# Publish a freshly built update branch. The checkout keeps no credentials on
# disk, so the token is passed for this one command only.
set -euo pipefail
branch="${1:?branch name required}"
token="${GH_TOKEN:?GitHub token required}"
encoded=$(printf 'x-access-token:%s' "${token}" | base64 | tr -d '\n')
auth="AUTHORIZATION: basic ${encoded}"
target="refs/heads/${branch}"
existing=$(git -c "http.extraheader=${auth}" ls-remote --heads origin "${target}")
if [[ -n "${existing}" ]]; then
  echo "ref already exists: ${target}" >&2
  exit 1
fi
published=$(git rev-parse --verify "refs/heads/${branch}")
git -c "http.extraheader=${auth}" push origin "${published}:${target}"
printf 'DEPENDENCY_CANDIDATE %s %s\n' "${target}" "${published}"
