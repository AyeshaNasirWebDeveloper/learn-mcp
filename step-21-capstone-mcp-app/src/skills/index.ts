// Skills over MCP (extension io.modelcontextprotocol/skills), built on the MCP
// SDK's implementation (@modelcontextprotocol/server/ext/skills).
//
// WHAT THE SDK DOES: declares the extension, registers skills/list, skills/get
// and the skill:// resource reads, validates every entry, and sets ttlMs and
// cacheScope on every result.
//
// WHAT THIS FILE DECIDES:
//   - WHICH skills a caller sees: the shared weekly-reorder-review skill, and the
//     company-reorder-playbook skill built from THE CALLER'S OWN company's settings.
//   - HOW the company is known: from the TenantContext of the verified token,
//     never from a URI, cursor or header the client sends. Every path (list,
//     get, read) goes through the same source, so none can reach another company.
//   - CACHING: every result depends on the caller's company, so every one is
//     cacheScope "private", and ttlMs is 0 so a manager's change shows at once.
//   - APPROVAL: each skill is served with a manifest of SHA-256 digests of its
//     exact bytes, so a client's approval is bound to the content.
//
// THE PLAIN-TOOL FALLBACK: a client without Skills over MCP calls
// run_weekly_reorder_review, which applies the same rules and returns the same
// proposals (src/inventory/tools.ts). Nothing depends on the skill to work.
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { toSafeError, type TenantDb } from "../db";
import { readPlaybook, type Playbook } from "../inventory/repo";
import type { TenantContext } from "../tenant";
import { PLAYBOOK_SKILL_NAME, PLAYBOOK_SKILL_URI, renderPlaybookSkill } from "./playbook";
import { SHARED_SKILL_NAME, SHARED_SKILL_URI, sharedSkillFiles } from "./shared";

/** Every skill result depends on the caller's company, so none may sit in a shared cache. */
export const SKILLS_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

const MIME = "text/markdown";
const uriOf = (skillName: string, file: string): string => `skill://${skillName}/${file}`;

async function sharedEntry(): Promise<Skill> {
  return skillEntry(SHARED_SKILL_NAME, sharedSkillFiles());
}

async function playbookEntry(playbook: Playbook): Promise<Skill> {
  return skillEntry(PLAYBOOK_SKILL_NAME, { "SKILL.md": renderPlaybookSkill(playbook) });
}

/** The digest of the playbook SKILL.md for these settings (what a client's approval is bound to). */
export async function playbookSkillDigest(playbook: Playbook): Promise<string> {
  const entry = await playbookEntry(playbook);
  if (entry.resources === "dynamic") throw new Error("the playbook skill always has a manifest");
  const self = entry.resources.find((resource) => resource.uri === PLAYBOOK_SKILL_URI);
  if (!self) throw new Error("the playbook manifest has no SKILL.md entry");
  return self.digest;
}

/** The skills THIS caller may see, read from THIS caller's database. Built once per request. */
export function createSkillSource(ctx: TenantContext, db: TenantDb): SkillSource {
  const loadPlaybook = async (): Promise<Playbook> => {
    try {
      return await readPlaybook(db, ctx);
    } catch (error) {
      // The request id, the error type and the Postgres code only.
      console.error("skills: playbook read failed", {
        requestId: ctx.requestId,
        errorName: error instanceof Error ? error.name : typeof error,
        code: toSafeError(error).code ?? "none",
      });
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The reorder playbook is temporarily unavailable. Try again in a moment.");
    }
  };

  return {
    // The whole catalogue is two entries, so there is never a second page.
    async list() {
      return { skills: [await sharedEntry(), await playbookEntry(await loadPlaybook())] };
    },

    // Exactly two URIs are served. Anything else is undefined, which the SDK turns into -32602.
    async get(uri) {
      if (uri === SHARED_SKILL_URI) return sharedEntry();
      if (uri === PLAYBOOK_SKILL_URI) return playbookEntry(await loadPlaybook());
      return undefined;
    },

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
    strict: true,
  });
}
