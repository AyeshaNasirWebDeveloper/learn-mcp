// Better Auth: the OAuth authorization server for this MCP server.
//
// Who does what:
// - Better Auth (this file) signs people in, stores users, sessions, companies
//   and OAuth clients in D1, and issues signed access tokens (JWTs).
// - identity.ts checks those tokens on every /mcp request.
// D1 holds ONLY auth data. The notes stay in Workers KV.
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { env } from "cloudflare:workers";
import { cimdPlugin } from "./cimd";
import { isApprovedRedirectUri } from "./redirect-policy";

/** The Better Auth routes live under this path, so the issuer is <base>/api/auth. */
export const AUTH_BASE_PATH = "/api/auth";
export const SIGN_IN_PAGE = "/sign-in";
export const CONSENT_PAGE = "/consent";
export const CHOOSE_COMPANY_PAGE = "/choose-company";

/** The access-token claim that carries the company chosen at sign-in. */
export const ORG_CLAIM = "org_id";

/**
 * The scopes this server offers. The first four are identity/refresh scopes;
 * the tools:* scopes are the per-tool gates in tool-scopes.ts. They are listed
 * here (and advertised in the protected-resource metadata) so MCP clients
 * request them during sign-in: the token then carries them in `scope`, and the
 * scope challenge in each tool can check them without a second round trip.
 */
export const OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "tools:read",
  "tools:write",
  "tools:admin",
] as const;

/** The public base URL, for example https://learn-mcp-step-04.<subdomain>.workers.dev. */
export function baseUrl(): string {
  return env.BETTER_AUTH_URL.replace(/\/+$/, "");
}

/** The protected resource: every access token is issued FOR this exact URL (its audience). */
export function mcpResource(): string {
  return `${baseUrl()}/mcp`;
}

/** The issuer that signs our tokens (Better Auth's base URL plus its base path). */
export function issuer(): string {
  return `${baseUrl()}${AUTH_BASE_PATH}`;
}

/** CIMD stays off unless this is exactly "true" (see cimd.ts for why). */
export function cimdEnabled(): boolean {
  // String(): wrangler types the var as the literal "false" from wrangler.jsonc.
  return String(env.CIMD_ENABLED) === "true";
}

// The company a session starts in: the user's oldest membership. In Step 04
// every user has exactly one (their personal company, created at sign-up).
async function firstOrganizationId(userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(
    `SELECT "organizationId" FROM "member" WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1`,
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

/** The organization plugin's options, shared with members.ts (getOrgAdapter needs the same ones). */
export const ORG_OPTIONS = {
  // Roles in this step: "admin" (the creator) and "member".
  creatorRole: "admin",
  // Users cannot create extra companies through the API; the personal
  // company is created by the server at sign-up (see the hook below).
  allowUserToCreateOrganization: false,
} as const;

/** True when the user is a member of the company (checked against D1, never trusted from a session). */
async function isMember(userId: string, organizationId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare(
    `SELECT 1 AS ok FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1`,
  )
    .bind(userId, organizationId)
    .first<{ ok: number }>();
  return row !== null;
}

/** How many companies the user belongs to (more than one: show the company picker). */
async function membershipCount(userId: string): Promise<number> {
  const row = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

function createAuth() {
  return betterAuth({
    // D1 binding passed directly: Better Auth detects D1 and uses its D1 dialect.
    database: env.AUTH_DB,
    baseURL: baseUrl(),
    basePath: AUTH_BASE_PATH,
    // Signs cookies and the OAuth query. A Wrangler secret in production,
    // .dev.vars locally. Never in code or in git.
    secret: env.BETTER_AUTH_SECRET,
    // Browser POSTs (sign-in, consent) are only accepted from our own origin.
    trustedOrigins: [baseUrl()],
    // Email + password: no outside accounts needed. There is no email sender in
    // this step, so addresses are NOT verified (a known limitation).
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // The JWT plugin's /token endpoint would hand out session JWTs; we only
    // want OAuth access tokens, so it is switched off.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: {
        create: {
          // First sign-up: create a personal company with this user as admin.
          // Called without headers, so Better Auth treats it as a server action
          // for exactly this userId.
          after: async (user) => {
            await getAuth().api.createOrganization({
              body: {
                name: `${user.name || "My"} company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // Every new session starts in the user's company, so the OAuth step
          // below can read it from the session.
          before: async (session) => {
            const organizationId = await firstOrganizationId(session.userId);
            return { data: { ...session, activeOrganizationId: organizationId } };
          },
        },
      },
    },
    plugins: [
      // Signs access tokens. The keys live in D1 (private keys encrypted with the secret).
      jwt({ disableSettingJwtHeader: true }),
      organization(ORG_OPTIONS),
      // mcp() IS the OAuth server (it wraps Better Auth's OAuth provider).
      mcp({
        resource: mcpResource(),
        // Offer (and advertise) the identity scopes plus the per-tool scopes,
        // so a connecting client asks for them and the issued token carries
        // them. Dynamic Client Registration registers clients with this list.
        scopes: [...OAUTH_SCOPES],
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,
        // Dynamic Client Registration: how Claude and ChatGPT register while
        // CIMD is off. "Unauthenticated" because the client has no account yet.
        // PKCE (S256) stays required for these clients (Better Auth's default).
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Better Auth already demands an exact match with a registered URI;
        // we also demand that it is a documented Claude/ChatGPT/loopback callback.
        validateRedirectUri: (redirectUri, _registered, defaultResult) =>
          defaultResult && isApprovedRedirectUri(redirectUri),
        // After sign-in, record WHICH company this authorization is for. It is
        // read from the signed-in session (or, right after sign-up, from the
        // user's membership in D1), never from anything the client sent.
        // Step 07: someone who belongs to more than one company is sent to
        // /choose-company once per authorization, picks one (Better Auth's
        // set-active checks the membership), and continues. That is how a
        // user "switches" company: by reconnecting. A token never changes company.
        postLogin: {
          page: CHOOSE_COMPANY_PAGE,
          shouldRedirect: async ({ user, isContinuation }) =>
            !isContinuation && (await membershipCount(user.id)) > 1,
          consentReferenceId: async ({ user, session }) => {
            const active = session.activeOrganizationId;
            // At sign-up Better Auth creates the session BEFORE the user hook
            // creates the personal company, so that first session has no
            // active company yet: fall back to the user's membership. An active
            // company the user no longer belongs to is never used.
            const orgId =
              typeof active === "string" && active !== "" && (await isMember(user.id, active))
                ? active
                : await firstOrganizationId(user.id);
            if (orgId === null) {
              throw new APIError("FORBIDDEN", { message: "Your account has no company." });
            }
            return orgId;
          },
        },
        // Put that company into the signed access token. Better Auth strips any
        // attempt to overwrite its own claims (iss, sub, aud, exp, ...).
        customAccessTokenClaims: ({ referenceId }) =>
          referenceId ? { [ORG_CLAIM]: referenceId } : {},
        // The Worker builds one auth instance per isolate; remember the seed
        // of the resource table per process instead of re-reading it.
        resourceSeedScope: "process",
      }),
      // CIMD only when explicitly enabled. Without the plugin, discovery does
      // not advertise client_id_metadata_document_supported.
      ...(cimdEnabled() ? [cimdPlugin()] : []),
    ],
  });
}

type Auth = ReturnType<typeof createAuth>;
let cached: Auth | undefined;

/**
 * One Better Auth instance per Worker isolate. It holds configuration only,
 * never user data, so reusing it across requests is safe (book lesson 17.4).
 */
export function getAuth(): Auth {
  cached ??= createAuth();
  return cached;
}
