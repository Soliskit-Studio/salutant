#!/usr/bin/env bash
# Lint the workflows with actionlint and the shell scripts with shellcheck, at
# pinned versions checked by hash. actionlint also runs shellcheck on every
# run: block because shellcheck is on its PATH.
set -euo pipefail
tools=$(mktemp -d)
trap 'rm -rf -- "${tools}"' EXIT
curl --fail --location --retry 2 -o "${tools}/shellcheck.tar.gz" https://github.com/koalaman/shellcheck/releases/download/v0.11.0/shellcheck-v0.11.0.linux.x86_64.tar.gz
curl --fail --location --retry 2 -o "${tools}/actionlint.tar.gz" https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz
printf '%s  %s\n' \
  b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6 "${tools}/shellcheck.tar.gz" \
  8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 "${tools}/actionlint.tar.gz" | sha256sum -c -
tar -xzf "${tools}/shellcheck.tar.gz" -C "${tools}"
tar -xzf "${tools}/actionlint.tar.gz" -C "${tools}" actionlint
export PATH="${tools}/shellcheck-v0.11.0:${tools}:${PATH}"
shellcheck --version | grep -Fx 'version: 0.11.0'
actionlint -version | head -1 | grep -Fx '1.7.12'
actionlint
git ls-files -z '*.sh' | xargs -0 -r shellcheck
