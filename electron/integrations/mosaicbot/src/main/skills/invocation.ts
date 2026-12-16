import type { SkillEntry } from './types.js';

/**
 * Builds the LLM prompt for an explicit /skill invocation.
 * The full skill content is embedded so the model receives the
 * complete instruction set, not just the description.
 */
export function buildSkillInvocationPrompt(entry: SkillEntry, args?: string): string {
  const trimmed = (args ?? '').trim();
  const argLine = trimmed.length > 0
    ? 'The user invoked the skill /' + entry.name + ' with these arguments: ' + trimmed
    : 'The user invoked the skill /' + entry.name + ' with no arguments.';

  return [
    argLine,
    '',
    'Follow the complete skill instructions below exactly.',
    '',
    '<skill name="' + entry.name + '" path="' + entry.filePath + '">',
    entry.content.trim(),
    '</skill>',
  ].join('\n');
}
