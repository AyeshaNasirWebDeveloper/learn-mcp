// Skills over MCP (extension io.modelcontextprotocol/skills), built on the MCP
// SDK's own implementation (@modelcontextprotocol/server/ext/skills).
//
// WHAT THE SDK DOES: declares the extension in the server's capabilities,
// registers the skills/list and skills/get methods and the skill:// resource
// template (resources/read), pages and validates every entry, and puts
// ttlMs and cacheScope on every result (2026-07-28 clients).
//
// WHAT THIS FILE DECIDES (the SDK cannot know it):
//   - WHICH skills a caller sees: the shared monthly-sales-review skill, and the
//     company-playbook skill built from THE CALLER'S OWN company's settings.
//   - HOW the company is known: this source is built per request, inside
//     createServer, from the TenantContext that came from the verified token
//     and the live membership check. A skill URI, a cursor or a header sent by
//     the client is never used to pick a company. There is no code path that
//     reads another company's playbook.
//   - ALL THREE PATHS use that same source: skills/list, skills/get and
//     resources/read each go through the functions below, so filtering only the
//     list (which would leave get and read open) is not what happens here. A URI
//     that is not one of the two skills this caller may read is not served at
//     all: skills/get answers -32602 and resources/read answers -32602 with the
//     URI, the same answer as for a skill that does not exist anywhere.
//   - CACHING: every result depends on the caller's company, so every one is
//     cacheScope "private". The SDK takes one hint for the whole extension, so
//     the shared skill is private too (never wrong, only less shareable).
//     ttlMs is 0: an admin's change must be visible on the next request.
//   - APPROVAL: both skills are served with a manifest of SHA-256 digests of the
//     exact bytes (see company-playbook.ts for why not "dynamic"), so a client
//     binds its approval to the content and asks again when the content changes.
//
// Not implemented on purpose: resources/directory/read (optional; the extension
// is declared without directoryRead) and listing skills in resources/list.
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { getCompanyPlaybook, type PlaybookTexts } from "../company-playbook";
import { toSafeError, type TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { PLAYBOOK_SKILL_NAME, PLAYBOOK_SKILL_URI, renderPlaybookSkill } from "./company-playbook";
import { SHARED_SKILL_NAME, SHARED_SKILL_URI, sharedSkillFiles } from "./shared";

/** Every skill result depends on the caller's company, so none may sit in a shared cache. */
export const SKILLS_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

const MIME = "text/markdown";
const uriOf = (skillName: string, file: string): string => `skill://${skillName}/${file}`;

async function sharedEntry(): Promise<Skill> {
  return skillEntry(SHARED_SKILL_NAME, sharedSkillFiles());
}

async function playbookEntry(playbook: PlaybookTexts): Promise<Skill> {
  return skillEntry(PLAYBOOK_SKILL_NAME, { "SKILL.md": renderPlaybookSkill(playbook) });
}

/** The digest of the company-playbook SKILL.md for these settings (what a client's approval is bound to). */
export async function playbookDigest(playbook: PlaybookTexts): Promise<string> {
  const entry = await playbookEntry(playbook);
  if (entry.resources === "dynamic") throw new Error("the playbook skill always has a manifest");
  const self = entry.resources.find((resource) => resource.uri === PLAYBOOK_SKILL_URI);
  if (!self) throw new Error("the playbook manifest has no SKILL.md entry");
  return self.digest;
}

/** The skills THIS caller may see, over THIS caller's database. Built once per request. */
export function createSkillSource(ctx: TenantContext, db: TenantDb): SkillSource {
  // One database read, only for company-playbook, only for ctx.orgId.
  const loadPlaybook = async (): Promise<PlaybookTexts> => {
    try {
      return await getCompanyPlaybook(ctx, db);
    } catch (error) {
      // Same rule as the tools: the request id, the error type and the
      // Postgres code only. Never the message, the SQL or the company id.
      console.error("skills: playbook read failed", {
        requestId: ctx.requestId,
        errorName: error instanceof Error ? error.name : typeof error,
        code: toSafeError(error).code ?? "none",
      });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The company playbook is temporarily unavailable. Try again in a moment.");
    }
  };

  return {
    // The whole catalog is two entries, so there is never a second page.
    async list() {
      const playbook = await loadPlaybook();
      return { skills: [await sharedEntry(), await playbookEntry(playbook)] };
    },

    // Exactly two URIs are served. Anything else (another company's guessed
    // URI, a typo, a file path) is undefined, which the SDK turns into -32602.
    async get(uri) {
      if (uri === SHARED_SKILL_URI) return sharedEntry();
      if (uri === PLAYBOOK_SKILL_URI) return playbookEntry(await loadPlaybook());
      return undefined;
    },

    // File contents: the same function that produced the digests produces
    // these bytes, so what is served always matches the manifest it came with
    // (unless the admin saves between a client's get and read; the client then
    // sees a digest mismatch and fetches the entry again).
    async read(uri): Promise<SkillReadResult | undefined> {
      if (uri === PLAYBOOK_SKILL_URI) return { text: renderPlaybookSkill(await loadPlaybook()), mimeType: MIME };
      for (const [file, text] of Object.entries(sharedSkillFiles())) {
        if (uri === uriOf(SHARED_SKILL_NAME, file)) return { text, mimeType: MIME };
      }
      return undefined;
    },
  };
}

/** The extension for one request's server. Attach it before the server connects (server.ts does). */
export function createSkillsExtension(ctx: TenantContext, db: TenantDb): SkillsExtension {
  return new SkillsExtension({
    source: createSkillSource(ctx, db),
    cacheHint: SKILLS_CACHE_HINT,
    // A skill entry that fails the SDK's checks is an error, not a silent drop.
    strict: true,
  });
}
