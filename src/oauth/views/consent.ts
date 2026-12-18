/**
 * Consent Page View
 *
 * Renders the OAuth consent page for collecting HappyFox credentials.
 * Uses femto 3 for minimal, semantic HTML styling. Both pages follow the visitor's light or dark
 * color scheme, so their own rules take every color from a --femto-* token.
 */

import { ConsentPageData, SCOPE_DESCRIPTIONS, HappyFoxScope } from '../types';
import { escapeHtml } from '../../views/escape-html';

/**
 * Render the OAuth consent page
 *
 * @param data - Page data including client info, scopes, and form state
 * @returns HTML string
 */
export function renderConsentPage(data: ConsentPageData): string {
  const scopeList = data.requestedScopes
    .map(scope => {
      const description = SCOPE_DESCRIPTIONS[scope as HappyFoxScope] || scope;
      return `<li>${escapeHtml(description)}</li>`;
    })
    .join('\n          ');

  const errorHtml = data.error
    ? `
      <div role="alert">
        <strong>Error:</strong> ${escapeHtml(data.error)}
      </div>`
    : '';

  // The client_id host of a CIMD client is the one domain it proved it controls; the name is its own claim.
  const clientDomainHtml = data.clientDomain ? ` (${escapeHtml(data.clientDomain)})` : '';

  // Any program on this computer could be listening on a loopback redirect, whatever name the client claims.
  const loopbackWarningHtml = data.redirectIsLoopback
    ? `
        <p class="loopback-warning"><strong>Warning:</strong> this address is on your own computer, so any program running on it could receive the access. Continue only if you just started connecting from an app you trust.</p>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>Connect to HappyFox</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@leoherzog/femto@3/dist/femto.min.css">
  <style>
    :root { --femto-font-size: 100%; }
    .client-header { text-align: center; margin-bottom: 2rem; }
    .loopback-warning { color: var(--femto-del-color); }
    [role=alert] { margin-bottom: var(--femto-block-spacing-vertical); padding: var(--femto-block-spacing-vertical) var(--femto-block-spacing-horizontal); border-radius: var(--femto-border-radius); background-color: var(--femto-del-color); color: var(--femto-background-color); }
    .scope-list { margin: 1rem 0; padding-left: 1.5rem; }
    .scope-list li { margin: 0.5rem 0; }
    .scope-note { font-size: 0.875rem; }
    #email-status { font-size: 0.875rem; }
    #permission-warnings { margin: 0.25rem 0 0; padding-left: 1.25rem; font-size: 0.875rem; color: var(--femto-del-color); }
    .security-note { text-align: center; font-size: 0.875rem; margin-top: 2rem; }
    .security-note p { color: var(--femto-muted-color); }
  </style>
</head>
<body>
  <main class="container">
    <article>
      <header class="client-header">
        <h1>Connect to HappyFox</h1>
        <p>
          <strong>${escapeHtml(data.clientName)}</strong>${clientDomainHtml}
          is requesting access to your HappyFox account.
        </p>
        <p>Access will be sent to <strong>${escapeHtml(data.redirectHost)}</strong>.</p>${loopbackWarningHtml}
      </header>

      ${errorHtml}

      <section>
        <p><strong>This will allow ${escapeHtml(data.clientName)} to:</strong></p>
        <ul class="scope-list">
          ${scopeList}
        </ul>
        <p class="scope-note">
          The API key and auth code open the whole HappyFox account, not just your own work.
          Your staff ID is the default agent for replies, notes and other attributed actions; the
          assistant may name another agent's ID instead, so it does not limit what the key can do.
        </p>
        <p class="scope-note">
          HappyFox still checks the acting agent's role: moving tickets to another category needs a
          move permission, deleting assets needs Manage Assets, and creating contacts with an asset
          needs Manage all Contacts.
        </p>
      </section>

      <form method="POST" data-scopes="${escapeHtml(data.requestedScopes.join(' '))}">${data.csrfToken ? `
        <input type="hidden" name="csrf_token" value="${escapeHtml(data.csrfToken)}">` : ''}
        <fieldset>
          <label for="account-name">Account Subdomain</label>
          <input
            type="text"
            id="account-name"
            name="account_name"
            placeholder="acme"
            value="${escapeHtml(data.formData?.accountName || '')}"
            required
            autocomplete="organization"
            aria-describedby="account-helper"
          >
          <small id="account-helper">Your HappyFox URL: https://<strong>subdomain</strong>.happyfox.com, or .happyfox.net for EU-hosted accounts</small>

          <label for="api-host">Custom Domain (optional)</label>
          <input
            type="text"
            id="api-host"
            name="api_host"
            placeholder="support.example.com"
            value="${escapeHtml(data.formData?.apiHost || '')}"
            autocomplete="off"
            spellcheck="false"
            aria-describedby="host-helper"
          >
          <small id="host-helper">Only if your HappyFox account uses a custom domain. Enter the host name alone; API requests then go to that domain instead of the subdomain.</small>

          <label for="api-key">API Key</label>
          <input
            type="password"
            id="api-key"
            name="api_key"
            placeholder="Enter your API key"
            required
            autocomplete="off"
          >

          <label for="auth-code">Auth Code</label>
          <input
            type="password"
            id="auth-code"
            name="auth_code"
            placeholder="Enter your auth code"
            required
            autocomplete="off"
            aria-describedby="api-helper"
          >
          <small id="api-helper">Find these in HappyFox: Apps &rarr; Goodies &rarr; API</small>

          <label for="staff-email">Your Staff Email</label>
          <input
            type="email"
            id="staff-email"
            name="email"
            placeholder="you@company.com"
            value="${escapeHtml(data.formData?.email || '')}"
            required
            autocomplete="email"
            aria-describedby="email-helper"
          >
          <small id="email-helper">Must match your email in HappyFox staff settings. The agent must be active.</small>
          <div id="email-status" role="status"></div>
        </fieldset>

        <fieldset>
          <legend>Region</legend>
          <label>
            <input
              type="radio"
              name="region"
              value="us"
              ${(data.formData?.region || 'us') === 'us' ? 'checked' : ''}
            >
            US (.happyfox.com)
          </label>
          <label>
            <input
              type="radio"
              name="region"
              value="eu"
              ${data.formData?.region === 'eu' ? 'checked' : ''}
            >
            EU (.happyfox.net)
          </label>
        </fieldset>

        <button type="submit">Connect HappyFox Account</button>
        <button type="submit" name="action" value="deny" formnovalidate class="secondary outline">Deny</button>
      </form>

      <footer class="security-note">
        <p>Your credentials are encrypted and stored securely.<br>
        They are never shared with ${escapeHtml(data.clientName)} or third parties.</p>
      </footer>
    </article>
  </main>
  <script>
(function() {
  var form = document.querySelector('form');
  var emailInput = form.querySelector('input[name="email"]');
  var accountInput = form.querySelector('input[name="account_name"]');
  var apiKeyInput = form.querySelector('input[name="api_key"]');
  var authCodeInput = form.querySelector('input[name="auth_code"]');
  var apiHostInput = form.querySelector('input[name="api_host"]');
  var csrfInput = form.querySelector('input[name="csrf_token"]');
  var status = document.getElementById('email-status');
  var scopes = (form.getAttribute('data-scopes') || '').split(' ').filter(Boolean);

  var warningList = document.createElement('ul');
  warningList.id = 'permission-warnings';
  warningList.hidden = true;
  status.parentNode.insertBefore(warningList, status.nextSibling);

  function showWarnings(warnings) {
    warningList.textContent = '';
    (warnings || []).forEach(function(text) {
      var item = document.createElement('li');
      item.textContent = text;
      warningList.appendChild(item);
    });
    warningList.hidden = warningList.childNodes.length === 0;
  }

  emailInput.addEventListener('blur', function() {
    var email = emailInput.value.trim();
    var accountName = accountInput.value.trim();
    var apiKey = apiKeyInput.value;
    var authCode = authCodeInput.value;
    var regionEl = form.querySelector('input[name="region"]:checked');
    var region = regionEl ? regionEl.value : 'us';

    showWarnings([]);
    if (!email || !accountName || !apiKey || !authCode) {
      status.textContent = '';
      status.removeAttribute('aria-busy');
      emailInput.removeAttribute('aria-invalid');
      return;
    }

    status.textContent = 'Checking...';
    status.setAttribute('aria-busy', 'true');
    status.style.color = 'inherit';

    fetch('/api/validate-staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfInput ? csrfInput.value : '' },
      body: JSON.stringify({
        accountName: accountName, apiKey: apiKey, authCode: authCode, region: region,
        apiHost: apiHostInput.value.trim(), email: email, scopes: scopes
      })
    })
    .then(function(res) { return res.json(); })
    .then(function(data) {
      status.removeAttribute('aria-busy');
      if (data.valid) {
        status.innerHTML = '\\u2713 Found: <strong>' + escapeHtmlJs(data.staffName) + '</strong>';
        status.style.color = 'var(--femto-ins-color)';
        emailInput.setAttribute('aria-invalid', 'false');
        showWarnings(data.warnings);
      } else {
        status.textContent = '\\u2717 ' + data.error;
        status.style.color = 'var(--femto-del-color)';
        emailInput.setAttribute('aria-invalid', 'true');
      }
    })
    .catch(function() {
      status.removeAttribute('aria-busy');
      status.textContent = '\\u2717 Connection error';
      status.style.color = 'var(--femto-del-color)';
    });
  });

  function escapeHtmlJs(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  }
})();
  </script>
</body>
</html>`;
}

/**
 * Render a simple error page
 *
 * @param title - Error title
 * @param message - Error message
 * @returns HTML string
 */
export function renderErrorPage(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@leoherzog/femto@3/dist/femto.min.css">
  <style>
    :root { --femto-font-size: 100%; }
  </style>
</head>
<body>
  <main class="container">
    <article>
      <header style="text-align: center;">
        <h1>${escapeHtml(title)}</h1>
      </header>
      <p style="text-align: center;">${escapeHtml(message)}</p>
      <footer style="text-align: center;">
        <a href="javascript:history.back()" role="button" class="secondary">Go Back</a>
      </footer>
    </article>
  </main>
</body>
</html>`;
}
