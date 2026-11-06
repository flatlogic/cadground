import { readFile } from "node:fs/promises";

export const CADGROUND_SKILL_URI = "skill://cadground/SKILL.md";
export const CADGROUND_SKILL_TOOL = "get_cadground_skill";
export const CADGROUND_SKILL_RULE = "BEFORE CALLING ANY OTHER CADGROUND MCP METHOD, IT IS MANDATORY TO READ AND FOLLOW THE COMPLETE CADGROUND SKILL BELOW.";
export const CADGROUND_SKILL_DESCRIPTION = "Mandatory instructions for every CADground MCP interaction: inspection, navigation, measurements, files, editing, and reconstruction. Read the complete skill before using any other CADground tool.";

export async function readCadgroundSkill(): Promise<string> {
  const text = await readFile(new URL("../../.agents/skills/cadground/SKILL.md", import.meta.url), "utf8");
  if (!text.trim()) {
    throw new Error("The mandatory CADground skill is empty.");
  }
  return text;
}

export function cadgroundInstructions(skill: string, connection: string): string {
  return `${CADGROUND_SKILL_RULE}
This applies to ALL CADground operations, not only reconstruction. If the full skill below is unavailable or truncated, call ${CADGROUND_SKILL_TOOL} or read ${CADGROUND_SKILL_URI} first. Connection setup, discovery, and retrieving the skill are the only prerequisites exempt from this instruction.

${connection}

## Complete CADground skill

${skill}`;
}
