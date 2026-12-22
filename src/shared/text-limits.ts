/**
 * A line's longest description (docs/limits.md). Grouped time billing lists every entry's date,
 * hours and note in one line, so it is far longer than other text: about 8,000 entries with
 * 100-character notes. The resource API refuses longer ones (src/server/repositories/validation.ts),
 * and a grouped line that would pass it is cut short with a note saying how many entries it lists.
 */
export const MAX_LINE_DESCRIPTION_LENGTH = 1_000_000;
