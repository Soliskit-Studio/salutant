// The code-entry page and its assets (decision 5: the page is served by
// the service). Script and style are separate files because the CSP is
// script-src 'self' with no inline code (see the header rules in headers.js).
// The page has two stages: ask for the email address, then ask for the
// code. The challenge id lives only in page memory and stays out of the
// page's own address. The verify request carries it in its path, with
// the code and address in the body.

export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main>
  <h1>Sign in with email</h1>
  <form id="address-form">
    <label for="address">Email address</label>
    <input id="address" name="address" type="email" autocomplete="email" required>
    <button type="submit">Send code</button>
  </form>
  <form id="code-form" hidden>
    <label for="code">Six-digit code</label>
    <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code"
           pattern="[0-9]{6}" maxlength="6" required>
    <button type="submit">Continue</button>
    <button type="button" id="resend">Send a new code</button>
    <button type="button" id="restart">Start over</button>
  </form>
  <p id="message" role="status"></p>
</main>
<script src="/app.js"></script>
</body>
</html>
`

// Stage 1 posts the address to the service, which mails a code and sets
// a host-only SameSite=Strict cookie binding the challenge to this
// browser. Stage 2 checks the code and, when it is right, carries the
// browser to the app's callback with the short single-use code the
// service returns. The code is useless without the secret the app kept
// in its own cookie when it started the sign-in.
export const PAGE_JS = `(() => {
  const params = new URLSearchParams(location.search);
  const appOrigin = params.get('app') || '';
  const stateId = params.get('state') || '';
  const addressForm = document.getElementById('address-form');
  const codeForm = document.getElementById('code-form');
  const message = document.getElementById('message');
  const resendButton = document.getElementById('resend');
  const restartButton = document.getElementById('restart');
  let challengeId = '';
  let address = '';
  // One key per logical request. It lives only in this closure: never in a
  // URL, storage, the DOM or a log. A key is kept only after a network
  // failure (no response seen), so the retry is the same request. Once any
  // response arrives, even an error, the key is dropped: the service
  // records every response under its key and would replay it.
  let startKey = '';
  let startKeyAddress = '';
  let resendKey = '';
  let busy = false;

  addressForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    message.textContent = '';
    address = document.getElementById('address').value;
    try {
      if (!startKey || startKeyAddress !== address) {
        startKey = crypto.randomUUID();
        startKeyAddress = address;
      }
      const res = await fetch('/v1/challenges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': startKey,
        },
        body: JSON.stringify({ address, appOrigin, stateId }),
      });
      startKey = '';
      const data = await res.json();
      if (res.status === 429) {
        message.textContent = 'Please wait a little before asking for another code.';
        return;
      }
      if (!res.ok) {
        message.textContent = 'Something went wrong. Please try again.';
        return;
      }
      // Same message either way: the response never says whether the
      // address is on the list (R3).
      challengeId = data.challengeId || '';
      addressForm.hidden = true;
      codeForm.hidden = false;
      document.getElementById('code').focus();
      message.textContent = 'If we can sign you in, a code is on its way.';
    } catch {
      message.textContent = 'Something went wrong. Please try again.';
    } finally {
      busy = false;
    }
  });

  resendButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    resendButton.disabled = true;
    message.textContent = '';
    try {
      if (!resendKey) resendKey = crypto.randomUUID();
      const res = await fetch('/v1/challenges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': resendKey,
        },
        body: JSON.stringify({ resendOf: challengeId, address }),
      });
      resendKey = '';
      if (res.status === 429) {
        message.textContent = 'Please wait a little before asking for another code.';
      } else if (res.ok) {
        message.textContent = 'If we can sign you in, a new code is on its way.';
      } else {
        message.textContent = 'Something went wrong. Please try again.';
      }
    } catch {
      message.textContent = 'Something went wrong. Please try again.';
    } finally {
      busy = false;
      resendButton.disabled = false;
    }
  });

  // The way back to the email step. A code that never arrives (a dead or
  // expired sign-in gets the same answer as any other, R3) or a failed
  // finish must not trap the visitor, so this is always on offer.
  restartButton.addEventListener('click', () => {
    if (busy) return;
    challengeId = '';
    document.getElementById('code').value = '';
    codeForm.hidden = true;
    addressForm.hidden = false;
    document.getElementById('address').focus();
    message.textContent = '';
  });

  codeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    resendButton.disabled = true;
    message.textContent = '';
    try {
      const res = await fetch('/v1/challenges/' + encodeURIComponent(challengeId) + '/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: document.getElementById('code').value, address }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        message.textContent = 'That code did not work. Check it and try again.';
        return;
      }
      const target = new URL(data.callbackUrl);
      target.search = (target.search ? target.search + '&' : '?') + 'code=' + encodeURIComponent(data.code);
      location.assign(target.href);
    } catch {
      message.textContent = 'Something went wrong. Please try again.';
    } finally {
      busy = false;
      resendButton.disabled = false;
    }
  });
})();
`

export const PAGE_CSS = `body { font-family: -apple-system, system-ui, sans-serif; margin: 0; }
main { max-width: 22rem; margin: 4rem auto; padding: 0 1rem; }
label { display: block; margin-bottom: 0.5rem; }
input { font-size: 1.25rem; width: 100%; box-sizing: border-box; }
#code { letter-spacing: 0.5rem; }
button { margin-top: 1rem; font-size: 1rem; padding: 0.5rem 1rem; }
#message { min-height: 1.5rem; }
`
