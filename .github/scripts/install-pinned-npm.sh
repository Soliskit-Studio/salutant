#!/usr/bin/env bash
set -euo pipefail

# Resolve the pin from the project this job is about to install.
npm_pin=$(node -e '
  const pin = require("./package.json").engines?.npm;
  const exact = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
  if (typeof pin !== "string" || pin.trim() !== pin || !exact.test(pin) ||
      pin.split(".").some((part) => !Number.isSafeInteger(Number(part)))) {
    throw new Error("package.json engines.npm must be an exact stable version");
  }
  console.log(pin);
')
npm install --global "npm@${npm_pin}"
hash -r
actual=$(npm --version)
if [[ "${actual}" != "${npm_pin}" ]]; then
  printf 'Expected npm %s, got %s\n' "${npm_pin}" "${actual}" >&2
  exit 1
fi
