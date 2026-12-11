// The shared skill: `weekly-reorder-review`. The same files, byte for byte, for
// every company. It lives in the skills/ folder (version-controlled next to the
// tools it uses), is bundled at build time by scripts/build-skills.mjs, and holds
// no company's data: it only tells the model how to use the company-scoped tools.
import { SHARED_SKILL_FILES } from "./generated/shared-skill-files";

export const SHARED_SKILL_NAME = "weekly-reorder-review";
export const SHARED_SKILL_URI = `skill://${SHARED_SKILL_NAME}/SKILL.md`;

/** The shared skill's files, keyed by the path under the skill folder ("SKILL.md", "references/report-template.md"). */
export function sharedSkillFiles(): Record<string, string> {
  const prefix = `${SHARED_SKILL_NAME}/`;
  const files: Record<string, string> = {};
  for (const [path, text] of Object.entries(SHARED_SKILL_FILES)) {
    if (path.startsWith(prefix)) files[path.slice(prefix.length)] = text;
  }
  return files;
}
