// Test-only helper: create a JWT with a custom audience claim
// Uses the project's BETTER_AUTH_SECRET for signing (HS256)
// This is safe: the secret is already configured in .dev.vars for the project
import { encode } from 'lib0/base64url';
import { auth as bcrypt } from 'lib0/crypto'; // not actually needed

// The Better Auth JWT is signed with HS256 using BETTER_AUTH_SECRET
// We can manually craft a JWT with a different 'aud' claim

const SECRET = 'E0cWWJeZpMde3nrAFwDGAkru1V-Zl77dYW3HUnDumw0'; // BETTER_AUTH_SECRET

function b64url(obj: object): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function genJwt(aud: string, sub: string, orgId: string): string {
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const payload = b6url({
    sub, // user identifier
    org_id: orgId, // company identifier
    aud, // audience - we'll set this to something WRONG
    iss: 'https://learn-mcp-step-17.echomcp.workers.dev/api/auth', // issuer
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30, // 30 days expiry
    iat: Math.floor(Date.now() / 1000), // issued at
  });
  const signature = crypto.createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

async function main() {
  // Create a normal token first
  // (We'll use the existing auth flow for comparison)
  
  // Create a JWT with WRONG audience
  const wrongAudJwt = genJwt(
    'https://evil-domain.com/mcp', // WRONG audience
    'user-123', // sub
    'org-123' // orgId
  );
  
  console.log('JWT with wrong audience:', wrongAudJwt.substring(0, 80) + '...');
  
  // Now decode it to verify the claims
  const [headerB64, payloadB64, sigB64] = wrongAudJwt.split('.');
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
  console.log('Payload aud:', payload.aud);
  console.log('Payload sub:', payload.sub);
  console.log('Payload org_id:', payload.org_id);
  console.log('Payload iss:', payload.iss);
}

main();