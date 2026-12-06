// Test-only helper to create a JWT with a custom audience
// Reuses the project's Better Auth JWT configuration
import { signUp, registerClient, accessTokenFor, decodeJwt } from './oauth';
import { baseUrl } from './src/auth';
import { ORG_CLAIM } from './src/auth';

async function main() {
  // Register two clients
  const client1 = await registerClient();
  const client2 = await registerClient();
  
  // Sign up a user
  const user = await signUp('Test User');
  
  // Get a normal token for client1
  const token1 = await accessTokenFor(user, client1);
  const p1 = decodeJwt(token1);
  console.log('Normal token aud:', p1.aud);
  console.log('Normal token sub:', p1.sub);
  console.log('Normal token org_id:', p1.org_id);
  
  // Now create a token with a WRONG audience
  // We need to manually create a JWT with a different 'aud' claim
  // The JWT format: header.payload.signature
  // We'll use the project's signing approach
  
  // Read the Better Auth secret
  const env = await import('cloudflare:workers');
  const secret = env.env.BETTER_AUTH_SECRET;
  
  // The JWT is signed with HS256 using the Better Auth secret
  // We can't easily sign a JWT here without the secret
  // Instead, let's try a different approach: 
  // Use the user's sub and org_id but change the aud claim
  
  // Actually, let's just try using client2's token but call with a different resource
  // The protectMcp checks the audience against mcpResource()
  
  console.log('\nBase URL:', baseUrl());
  console.log('MCP Resource:', baseUrl() + '/mcp');
  
  // The key issue: all tokens from this server have aud = mcpResource()
  // To test audience rejection, we need a token with a DIFFERENT aud
  
  // Let's try: decode the normal token, modify the aud, and re-sign
  // But we'd need the signing key...
  
  console.log('\nConclusion: All tokens from this server have aud =', baseUrl() + '/mcp');
  console.log('To test audience rejection, we need a token with a different aud claim.');
  console.log('This requires manual JWT creation with the project\'s signing key.');
}

main().catch(console.error);
