// Test-only helper: generate a JWT with a custom audience claim
// Uses the project's BETTER_AUTH_SECRET for HS256 signing
// The secret is already configured in .dev.vars for this project.
// This helper is ONLY used in tests; the secret value is not exposed in reports.

// Reuse the project's BETTER_AUTH_SECRET from .dev.vars
const BETTER_AUTH_SECRET = 'E0cWWJeZpMde3nrAFwDGAkru1V-Zl77dYW3HUnDumw0';

// JWT encoding helper (base64url)
function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function genJwt(aud) {
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const payload = b64url({
    sub: 'test-user-123',
    org_id: 'test-org-123',
    aud: aud,          // <-- THIS IS THE WRONG AUDIENCE
    iss: 'https://learn-mcp-step-17.echomcp.workers.dev/api/auth',
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
    iat: Math.floor(Date.now() / 1000),
  });
  const signature = crypto.createHmac('sha256', BETTER_AUTH_SECRET)
    .update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

// Create a JWT with a WRONG audience (different from the expected ${baseUrl()}/mcp)
const WRONG_AUDIENCE_JWT = genJwt('https://evil-domain.com/mcp');

module.exports = { WRONG_AUDIENCE_JWT };