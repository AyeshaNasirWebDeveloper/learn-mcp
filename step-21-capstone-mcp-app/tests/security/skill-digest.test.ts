// Skill approval is bound to the exact bytes (SECURITY.md, risk R11). Each skill is served
// with a manifest of SHA-256 digests. These tests check that the digest is the hash of the
// bytes the server serves, and that any one-character change gives a different digest.
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { describe, expect, it } from "vitest";
import { DEFAULT_PLAYBOOK, type Playbook } from "../../src/inventory/repo";
import { playbookSkillDigest } from "../../src/skills";
import { renderPlaybookSkill, PLAYBOOK_SKILL_NAME, PLAYBOOK_SKILL_URI } from "../../src/skills/playbook";
import { SHARED_SKILL_NAME, SHARED_SKILL_URI, sharedSkillFiles } from "../../src/skills/shared";

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("skill digests (R11)", () => {
  it("the playbook skill's digest is the SHA-256 of the SKILL.md bytes the server serves", async () => {
    const digest = await playbookSkillDigest(DEFAULT_PLAYBOOK);
    expect(digest).toContain(await sha256Hex(renderPlaybookSkill(DEFAULT_PLAYBOOK)));
  });

  it("the shared weekly-reorder-review skill's manifest matches its SKILL.md bytes", async () => {
    const entry = await skillEntry(SHARED_SKILL_NAME, sharedSkillFiles());
    if (entry.resources === "dynamic") throw new Error("the shared skill always has a manifest");
    const self = entry.resources.find((resource) => resource.uri === SHARED_SKILL_URI);
    expect(self).toBeDefined();
    expect(self!.digest).toContain(await sha256Hex(sharedSkillFiles()["SKILL.md"]));
  });

  it("changing one character of the playbook changes its digest", async () => {
    const changed: Playbook = { ...DEFAULT_PLAYBOOK, reorder_notes: "Order on Tuesdays." };
    const again: Playbook = { ...DEFAULT_PLAYBOOK, reorder_notes: "Order on Tuesdays" };
    expect(await playbookSkillDigest(changed)).not.toBe(await playbookSkillDigest(again));
    expect(await playbookSkillDigest(changed)).not.toBe(await playbookSkillDigest(DEFAULT_PLAYBOOK));
  });

  it("names the skill and its URI consistently", () => {
    expect(PLAYBOOK_SKILL_URI).toBe(`skill://${PLAYBOOK_SKILL_NAME}/SKILL.md`);
  });
});
