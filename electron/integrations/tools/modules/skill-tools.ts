/**
 * Skill Tools — app-wide skill discovery and reading
 *
 * Skills are folders containing a SKILL.md file. They are app-wide (not
 * per-agent): every agent and the user see the same skill set.
 * Sources are scanned in order; later sources override earlier ones,
 * so workspace skills can shadow managed skills with the same name.
 */

import * as fs from "fs";
import * as path from "path";
import type { ToolModule, ToolDefinition } from "../types";

export interface SkillSource {
  /** Stable identifier, e.g. "managed" or "workspace" */
  id: string;
  /** Absolute path to the directory containing skill folders */
  dir: string;
}

export interface SkillToolsOptions {
  /** Sources in priority order; later entries override earlier ones */
  sources: SkillSource[];
}

interface ResolvedSkill {
  name: string;
  source: string;
  skillPath: string;
  description: string;
}

/** Parse minimal YAML-ish frontmatter: only name and description keys */
function parseFrontmatter(content: string): { name?: string; description?: string } {
  const out: { name?: string; description?: string } = {};
  if (!content.startsWith("---")) return out;
  const end = content.indexOf("\n---", 3);
  if (end === -1) return out;
  for (const line of content.slice(3, end).split("\n")) {
    const m = line.match(/^\s*(name|description)\s*:\s*(.+)\s*$/);
    if (m) out[m[1] as "name" | "description"] = m[2].trim().replace(/^"|"$/g, "");
  }
  return out;
}

/** Scan one source directory; returns skills that have a SKILL.md */
function scanSource(source: SkillSource): ResolvedSkill[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(source.dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: ResolvedSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(source.dir, entry.name, "SKILL.md");
    if (!fs.existsSync(skillPath)) continue;
    let content = "";
    try {
      content = fs.readFileSync(skillPath, "utf8");
    } catch {
      continue;
    }
    const fm = parseFrontmatter(content);
    found.push({
      name: entry.name,
      source: source.id,
      skillPath,
      description: fm.description ?? "",
    });
  }
  return found;
}

/** Build the merged skill list: later sources shadow earlier ones, sorted by name */
function resolveSkills(sources: SkillSource[]): ResolvedSkill[] {
  const byName = new Map<string, ResolvedSkill>();
  for (const source of sources) {
    for (const skill of scanSource(source)) {
      byName.set(skill.name, skill);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}


export function createSkillToolsModule(options: SkillToolsOptions): ToolModule {
  const { sources } = options;

  const listSkills: ToolDefinition = {
    name: "list_skills",
    description:
      "List all available skills (app-wide). Returns name, source and description for each skill.",
    inputSchema: { type: "object", properties: {} },
    handler: async () => {
      const skills = resolveSkills(sources).map((s) => ({
        name: s.name,
        source: s.source,
        description: s.description,
      }));
      return { success: true, data: skills };
    },
  };

  const readSkill: ToolDefinition = {
    name: "read_skill",
    description:
      "Read the full content of a skill by name. Use list_skills first to discover available skills.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Skill name (folder name)" } },
      required: ["name"],
    },
    handler: async (args) => {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) {
        return { success: false, code: "INVALID_REQUEST", error: "Missing required argument: name" };
      }
      const skills = resolveSkills(sources);
      const skill = skills.find((s) => s.name === name);
      if (!skill) {
        const available = skills.map((s) => s.name).join(", ");
        return {
          success: false,
          code: "TOOL_NOT_FOUND",
          error:
            `Skill not found: "${name}". Available skills: ${available || "(none)"}. ` +
            "Check the name for typos and call read_skill again with an exact name from the list, " +
            "or use list_skills to see each skill's description.",
        };
      }
      let content: string;
      try {
        content = fs.readFileSync(skill.skillPath, "utf8");
      } catch (err) {
        return {
          success: false,
          code: "EXECUTION_ERROR",
          error: `Could not read skill: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return {
        success: true,
        data: { name: skill.name, source: skill.source, description: skill.description, content },
      };
    },
  };

  return {
    name: "skills",
    displayName: "Skills",
    tools: [listSkills, readSkill],
    getSystemPrompt: () =>
      [
        "## Skills",
        "",
        "You can load step-by-step instructions (skills) on demand:",
        "- list_skills — discover available skills (name, source, description)",
        "- read_skill — load the full instructions for one skill by name",
        "Skills are app-wide and shared by all agents. Read a skill before attempting a task it covers.",
      ].join("\n"),
    actionPatterns: [],
  };
}