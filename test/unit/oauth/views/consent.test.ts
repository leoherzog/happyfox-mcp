import { describe, it, expect } from 'vitest';
import { renderConsentPage, renderErrorPage } from '../../../../src/oauth/views/consent';
import { ConsentPageData, SCOPE_DESCRIPTIONS, AVAILABLE_SCOPES } from '../../../../src/oauth/types';

// Note: escapeHtml is not exported, but we test it indirectly through renderConsentPage/renderErrorPage

describe('renderConsentPage', () => {
  const baseData: ConsentPageData = {
    clientName: 'Test Client',
    redirectHost: 'client.example',
    redirectIsLoopback: false,
    requestedScopes: ['happyfox:read'],
  };

  describe('basic rendering', () => {
    it('renders valid HTML document', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('<html lang="en"');
      expect(html).toContain('</html>');
    });

    it('includes page title', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<title>Connect to HappyFox</title>');
    });

    it('loads femto 3 as its only stylesheet, and reads only femto custom properties', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@leoherzog/femto@3/dist/femto.min.css">');
      expect(html.match(/<link /g)).toHaveLength(1);
      expect(html).not.toMatch(/var\(--(?!femto-)/);
    });

    it('follows the system color scheme at a fixed root size', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).not.toContain('data-theme');
      expect(html).toContain(':root { --femto-font-size: 100%; }');
    });
  });

  describe('client name rendering', () => {
    it('renders client name in header', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('Test Client');
    });

    it('escapes HTML in client name', () => {
      const data: ConsentPageData = {
        ...baseData,
        clientName: '<script>alert("xss")</script>',
      };
      const html = renderConsentPage(data);
      // Check the malicious content is escaped, not that <script> doesn't exist
      // (the page now has a legitimate script tag for email validation)
      expect(html).not.toContain('<script>alert');
      expect(html).toContain('&lt;script&gt;');
    });

    it('escapes ampersand in client name', () => {
      const data: ConsentPageData = {
        ...baseData,
        clientName: 'Foo & Bar',
      };
      const html = renderConsentPage(data);
      expect(html).toContain('Foo &amp; Bar');
    });

    it('escapes quotes in client name', () => {
      const data: ConsentPageData = {
        ...baseData,
        clientName: 'Test "Client"',
      };
      const html = renderConsentPage(data);
      expect(html).toContain('Test &quot;Client&quot;');
    });
  });

  describe('client identity', () => {
    it('shows the client_id host of a CIMD client next to its self-asserted name', () => {
      const html = renderConsentPage({ ...baseData, clientDomain: 'app.example.com' });
      expect(html).toMatch(/<strong>Test Client<\/strong> \(app\.example\.com\)\s+is requesting access/);
    });

    it('shows the name alone for a client without a verified domain', () => {
      const html = renderConsentPage(baseData);
      expect(html).toMatch(/<strong>Test Client<\/strong>\s+is requesting access/);
    });

    it('escapes HTML in the client domain', () => {
      const html = renderConsentPage({ ...baseData, clientDomain: '"><script>alert(1)</script>' });
      expect(html).not.toContain('"><script>alert(1)</script>');
      expect(html).toContain('(&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;)');
    });

    it('never loads the client logo or links its client_uri, even when handed them', () => {
      // describeConsent() returns logoUri and clientUri; a caller passing them through must not render them.
      const html = renderConsentPage({
        ...baseData,
        logoUri: 'https://logo.example/logo.png',
        clientUri: 'https://elsewhere.example',
      } as ConsentPageData);
      expect(html).not.toContain('<img');
      expect(html).not.toContain('logo.example');
      expect(html).not.toContain('elsewhere.example');
      expect(html).not.toContain('<a ');
    });
  });

  describe('redirect host', () => {
    it('shows where the access goes', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<p>Access will be sent to <strong>client.example</strong>.</p>');
    });

    it('escapes HTML in the redirect host', () => {
      const html = renderConsentPage({ ...baseData, redirectHost: 'evil.example"><script>alert(1)</script>' });
      expect(html).not.toContain('"><script>alert(1)</script>');
      expect(html).toContain('<strong>evil.example&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</strong>');
    });

    it('warns when the redirect goes to this computer', () => {
      const html = renderConsentPage({ ...baseData, redirectHost: '127.0.0.1', redirectIsLoopback: true });
      expect(html).toContain('<p class="loopback-warning"><strong>Warning:</strong> this address is on your own computer');
      expect(html).toContain('Continue only if you just started connecting from an app you trust.');
    });

    it('does not warn for a redirect to another host', () => {
      const html = renderConsentPage(baseData);
      expect(html).not.toContain('class="loopback-warning"');
    });
  });

  describe('CSRF token', () => {
    it('includes CSRF token hidden field when provided', () => {
      const data: ConsentPageData = {
        ...baseData,
        csrfToken: 'test-csrf-token-123',
      };
      const html = renderConsentPage(data);
      expect(html).toContain('name="csrf_token"');
      expect(html).toContain('value="test-csrf-token-123"');
      expect(html).toContain('type="hidden"');
    });

    it('omits CSRF field when token not provided', () => {
      const html = renderConsentPage(baseData);
      expect(html).not.toContain('<input type="hidden" name="csrf_token"');
    });

    it('sends the token with the live email check', () => {
      const html = renderConsentPage({ ...baseData, csrfToken: 'test-csrf-token-123' });
      expect(html).toContain(`'X-CSRF-Token': csrfInput ? csrfInput.value : ''`);
      expect(html).toContain(`form.querySelector('input[name="csrf_token"]')`);
    });

    it('escapes HTML in CSRF token', () => {
      const data: ConsentPageData = {
        ...baseData,
        csrfToken: 'token<script>',
      };
      const html = renderConsentPage(data);
      expect(html).toContain('value="token&lt;script&gt;"');
    });
  });

  describe('error message', () => {
    it('renders error section when error provided', () => {
      const data: ConsentPageData = {
        ...baseData,
        error: 'Invalid credentials',
      };
      const html = renderConsentPage(data);
      // ARIA in HTML allows role="alert" on a div, not on an article.
      expect(html).toContain('<div role="alert">');
      expect(html).toContain('Invalid credentials');
      expect(html).not.toMatch(/<article[^>]*role="alert"/);
      expect(html).not.toMatch(/<div role="alert"[^>]*aria-invalid/);
    });

    it('omits error section when no error', () => {
      const html = renderConsentPage(baseData);
      expect(html).not.toContain('role="alert"');
    });

    it('styles the error box as a card from femto tokens in the page stylesheet', () => {
      const html = renderConsentPage({ ...baseData, error: 'Invalid credentials' });
      expect(html).toContain(
        '[role=alert] { margin-bottom: var(--femto-block-spacing-vertical); ' +
        'padding: var(--femto-block-spacing-vertical) var(--femto-block-spacing-horizontal); ' +
        'border-radius: var(--femto-border-radius); background-color: var(--femto-del-color); ' +
        'color: var(--femto-background-color); }'
      );
      expect(html).not.toContain('article[role=alert]');
      expect(html).not.toMatch(/<div role="alert"[^>]*style=/);
    });

    it('escapes HTML in error message', () => {
      const data: ConsentPageData = {
        ...baseData,
        error: '<script>alert("xss")</script>',
      };
      const html = renderConsentPage(data);
      expect(html).toContain('&lt;script&gt;');
      expect(html).not.toContain('<script>alert');
    });
  });

  describe('form data persistence', () => {
    it('preserves account name from form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: {
          accountName: 'acme-corp',
        },
      };
      const html = renderConsentPage(data);
      expect(html).toContain('value="acme-corp"');
    });

    it('preserves email from form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: {
          email: 'test@example.com',
        },
      };
      const html = renderConsentPage(data);
      expect(html).toContain('value="test@example.com"');
    });

    it('escapes HTML in form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: {
          accountName: '<script>xss</script>',
          email: 'test@example.com">',
        },
      };
      const html = renderConsentPage(data);
      expect(html).toContain('value="&lt;script&gt;xss&lt;/script&gt;"');
      expect(html).toContain('value="test@example.com&quot;&gt;"');
    });

    it('handles empty form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: {},
      };
      const html = renderConsentPage(data);
      expect(html).toContain('name="account_name"');
      expect(html).toContain('value=""');
    });
  });

  describe('region selection', () => {
    it('defaults to US region when no form data', () => {
      const html = renderConsentPage(baseData);
      expect(html).toMatch(/name="region"\s+value="us"\s+checked/);
      expect(html).not.toMatch(/name="region"\s+value="eu"\s+checked/);
    });

    it('defaults to US region when region not specified in form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: { accountName: 'test' },
      };
      const html = renderConsentPage(data);
      expect(html).toMatch(/name="region"\s+value="us"\s+checked/);
    });

    it('selects EU region when specified in form data', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: { region: 'eu' },
      };
      const html = renderConsentPage(data);
      expect(html).toMatch(/name="region"\s+value="eu"\s+checked/);
      expect(html).not.toMatch(/name="region"\s+value="us"\s+checked/);
    });

    it('selects US region when explicitly specified', () => {
      const data: ConsentPageData = {
        ...baseData,
        formData: { region: 'us' },
      };
      const html = renderConsentPage(data);
      expect(html).toMatch(/name="region"\s+value="us"\s+checked/);
    });
  });

  describe('scope rendering', () => {
    it('renders single scope with description', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain(SCOPE_DESCRIPTIONS['happyfox:read']);
    });

    it('renders multiple scopes', () => {
      const data: ConsentPageData = {
        ...baseData,
        requestedScopes: ['happyfox:read', 'happyfox:write', 'happyfox:admin'],
      };
      const html = renderConsentPage(data);
      for (const scope of AVAILABLE_SCOPES) {
        expect(html).toContain(SCOPE_DESCRIPTIONS[scope]);
      }
    });

    it('describes the admin scope by the tools it gates, not HappyFox category management', () => {
      expect(SCOPE_DESCRIPTIONS['happyfox:admin']).toBe(
        'Delete tickets and assets, move tickets to another category, and replace the choices of ticket custom fields account-wide'
      );
      expect(SCOPE_DESCRIPTIONS['happyfox:admin']).not.toContain('manage categories');
    });

    it('names contact, contact group and asset writes under the write scope', () => {
      for (const noun of ['contacts', 'contact groups', 'assets', 'private notes']) {
        expect(SCOPE_DESCRIPTIONS['happyfox:write']).toContain(noun);
      }
    });

    it('states that the key is account-wide and the staff ID only a default', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('open the whole HappyFox account');
      expect(html).toContain('default agent');
      expect(html).toContain("does not limit what the key can do");
    });

    it('names the HappyFox role permissions the docs require', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('Manage Assets');
      expect(html).toContain('Manage all Contacts');
      expect(html).toContain('move permission');
    });

    it('hands the requested scopes to the staff check for permission warnings', () => {
      const html = renderConsentPage({ ...baseData, requestedScopes: ['happyfox:read', 'happyfox:admin'] });
      expect(html).toContain('data-scopes="happyfox:read happyfox:admin"');
      expect(html).toContain('scopes: scopes');
      expect(html).toContain('showWarnings(data.warnings)');
      // Warning text is inserted as text, never as markup.
      expect(html).toContain('item.textContent = text');
    });

    it('renders unknown scope as-is', () => {
      const data: ConsentPageData = {
        ...baseData,
        requestedScopes: ['custom:scope'],
      };
      const html = renderConsentPage(data);
      expect(html).toContain('custom:scope');
    });

    it('escapes HTML in scope descriptions', () => {
      const data: ConsentPageData = {
        ...baseData,
        requestedScopes: ['<script>xss</script>'],
      };
      const html = renderConsentPage(data);
      expect(html).toContain('&lt;script&gt;xss&lt;/script&gt;');
    });
  });

  describe('custom domain', () => {
    it('offers an optional api_host field', () => {
      const html = renderConsentPage(baseData);
      const field = html.match(/<input[^>]*name="api_host"[^>]*>/)?.[0] ?? '';
      expect(field).not.toBe('');
      expect(field).not.toContain('required');
    });

    it('sends the custom domain with the staff check', () => {
      expect(renderConsentPage(baseData)).toContain('apiHost: apiHostInput.value.trim()');
    });

    it('repopulates and escapes the entered custom domain', () => {
      const html = renderConsentPage({ ...baseData, formData: { apiHost: '"><script>alert(1)</script>' } });
      expect(html).not.toContain('"><script>alert(1)</script>');
      expect(html).toContain('value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    });
  });

  describe('form fields', () => {
    it('includes account_name field', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('name="account_name"');
      expect(html).toContain('type="text"');
      expect(html).toContain('required');
    });

    it('includes api_key field', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('name="api_key"');
      expect(html).toContain('type="password"');
    });

    it('includes auth_code field', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('name="auth_code"');
      expect(html).toContain('type="password"');
    });

    it('includes email field', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('name="email"');
      expect(html).toContain('type="email"');
    });

    it('includes submit button', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('type="submit"');
      expect(html).toContain('Connect HappyFox Account');
    });

    it('offers a Deny button that posts action=deny past the required fields', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<button type="submit" name="action" value="deny" formnovalidate class="secondary outline">Deny</button>');
      // Connect comes first, so Enter in a field submits it, not Deny.
      expect(html.indexOf('Connect HappyFox Account')).toBeLessThan(html.indexOf('>Deny</button>'));
    });

    it('has no Cancel link that leaves the client waiting', () => {
      const html = renderConsentPage(baseData);
      expect(html).not.toContain('history.back()');
      expect(html).not.toContain('Cancel');
    });

    it('puts each helper text directly after its field, labelled with for', () => {
      const html = renderConsentPage(baseData);
      for (const [id, helper] of [
        ['account-name', 'account-helper'],
        ['api-host', 'host-helper'],
        ['auth-code', 'api-helper'],
        ['staff-email', 'email-helper'],
      ]) {
        expect(html).toContain(`<label for="${id}">`);
        expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*aria-describedby="${helper}"[^>]*>\\s*<small id="${helper}">`));
      }
    });
  });

  describe('live staff check', () => {
    it('announces the result in a status region', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('<div id="email-status" role="status"></div>');
      expect(html).toContain("document.getElementById('email-status')");
    });

    it('marks the status busy while checking', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain("status.setAttribute('aria-busy', 'true')");
      // Cleared on success, on failure and when the check is skipped.
      expect(html.match(/status\.removeAttribute\('aria-busy'\)/g)).toHaveLength(3);
    });

    it('colors the result with femto tokens', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain("status.style.color = 'var(--femto-ins-color)'");
      expect(html).toContain("status.style.color = 'var(--femto-del-color)'");
    });
  });

  describe('security footer', () => {
    it('includes security notice', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('credentials are encrypted');
      expect(html).toContain('stored securely');
    });

    it('includes client name in security notice', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('never shared with Test Client');
    });

    it('mutes the notice on its paragraph, since femto colors every p with --femto-color', () => {
      const html = renderConsentPage(baseData);
      expect(html).toContain('.security-note p { color: var(--femto-muted-color); }');
      expect(html).not.toMatch(/\.security-note \{[^}]*color:/);
      expect(html).toMatch(/<footer class="security-note">\s*<p>Your credentials are encrypted/);
    });
  });
});

describe('renderErrorPage', () => {
  describe('basic rendering', () => {
    it('renders valid HTML document', () => {
      const html = renderErrorPage('Error', 'Something went wrong');
      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('<html lang="en"');
      expect(html).toContain('</html>');
    });

    it('loads femto 3 as its only stylesheet, and reads only femto custom properties', () => {
      const html = renderErrorPage('Error', 'Something went wrong');
      expect(html).toContain('<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@leoherzog/femto@3/dist/femto.min.css">');
      expect(html.match(/<link /g)).toHaveLength(1);
      expect(html).not.toMatch(/var\(--(?!femto-)/);
    });

    it('follows the system color scheme at a fixed root size', () => {
      const html = renderErrorPage('Error', 'Something went wrong');
      expect(html).toContain('<meta name="color-scheme" content="light dark">');
      expect(html).not.toContain('data-theme');
      expect(html).toContain(':root { --femto-font-size: 100%; }');
    });
  });

  describe('title rendering', () => {
    it('renders title in page title tag', () => {
      const html = renderErrorPage('Not Found', 'Page not found');
      expect(html).toContain('<title>Not Found</title>');
    });

    it('renders title in h1 tag', () => {
      const html = renderErrorPage('Not Found', 'Page not found');
      expect(html).toContain('<h1>Not Found</h1>');
    });

    it('escapes HTML in title', () => {
      const html = renderErrorPage('<script>xss</script>', 'Message');
      expect(html).toContain('&lt;script&gt;xss&lt;/script&gt;');
      expect(html).not.toContain('<script>xss</script>');
    });

    it('escapes ampersand in title', () => {
      const html = renderErrorPage('Error & Warning', 'Message');
      expect(html).toContain('Error &amp; Warning');
    });
  });

  describe('message rendering', () => {
    it('renders message in paragraph', () => {
      const html = renderErrorPage('Error', 'Something went wrong');
      expect(html).toContain('<p style="text-align: center;">Something went wrong</p>');
    });

    it('escapes HTML in message', () => {
      const html = renderErrorPage('Error', '<script>alert("xss")</script>');
      expect(html).toContain('&lt;script&gt;alert');
      expect(html).not.toContain('<script>alert');
    });

    it('escapes quotes in message', () => {
      const html = renderErrorPage('Error', 'Click "here" to continue');
      expect(html).toContain('Click &quot;here&quot; to continue');
    });
  });

  describe('navigation', () => {
    it('includes back button', () => {
      const html = renderErrorPage('Error', 'Message');
      expect(html).toContain('history.back()');
      expect(html).toContain('Go Back');
    });

    it('back button has correct styling', () => {
      const html = renderErrorPage('Error', 'Message');
      expect(html).toContain('role="button"');
      expect(html).toContain('class="secondary"');
    });
  });
});
