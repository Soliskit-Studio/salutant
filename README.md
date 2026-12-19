# Salutant

Email sign-in: a code to the inbox, a short single-use code to the app.

Salutant proves control of an email address and gives the browser a short,
single-use code for the app. The person requests a code and enters it in the
same browser. The app redeems the code with Salutant, using a secret only it
holds, before completing sign-in. Salutant does not manage the app's account or session.

This repo holds Phase 1: a local prototype that replaces outside services
with stand-ins. The local unit tests for the mock need no accounts,
credentials or access to outside services after setup. The repo also holds the code that
sends real email through Resend (`src/mail-resend.js`), the Worker entry
(`src/entry.js`, `wrangler.jsonc`) and a manual deploy workflow
(`.github/workflows/deploy.yml`). Phase 1 is merged, and the service is live at
https://salutant.soliskit.com since November 3, 2026, on the Workers Free plan,
in an owner-only trial: only the owner's address can sign in and no app is
registered yet, so end-to-end sign-in is still unverified.

## Layout

- [Requirements](docs/requirements.md) defines behavior and acceptance checks.
- `docs/evidence-record.md` holds the outside facts the requirements cite,
  with sources and check dates.
- `docs/mail/` describes the mail adapter contract.
- `docs/audit/` records the Phase 1 findings, twelve in all. The first six are:
  restoring saved data safely, getting the sign-in result to the app,
  how long a revoked signing key stays trusted, deleting old records,
  tying a code to one browser, and timing and processor time.
- `src/` holds the service, the stub app and the mail senders (the mock sender and the Resend sender).
- `tests/` holds the test suite, named by requirement.

## Run the local unit tests

Install the Node.js version pinned in `package.json`. From the repository root, install the pinned npm and the locked dependencies before running the tests:

```sh
npm install --global "npm@$(node -p 'require("./package.json").engines.npm')"
npm ci
npm test
```

The mock uses only Web Crypto and Node's built-in test runner. The
development tools (lint, format and type checks) are the `devDependencies`
in `package.json`.

## Limits and behavior

[Requirements](docs/requirements.md) records the approved values: code lifetime, request
limits, and the mail-budget policy. The [Evidence Record](docs/evidence-record.md)
holds provider facts and their sources. The [Salutant Project](https://github.com/users/soliskit/projects/8) tracks work order and current status. Requirements defines acceptance checks; the Evidence Record owns provider facts. Private scope and authority stay in the Playbook.

## License

[MIT](LICENSE.md)

## Contributing

See [Writing commits and pull requests](docs/contributing.md) for the message standard, optional per-clone editor setup and required description review.
