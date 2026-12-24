/** How much of the text before the first match a preview shows, in characters. */
const CONTEXT_BEFORE = 50;

/** Splits a query into words, in the form that matchesAll and previewAround compare. */
export function searchWords(query: string): string[] {
  return [...new Set(fold(query).split(/\s+/).filter(Boolean))];
}

/** Whether every word is somewhere in at least one of the texts. */
export function matchesAll(words: string[], texts: string[]): boolean {
  const folded = texts.map(fold);
  return words.every((word) => folded.some((text) => text.includes(word)));
}

/**
 * Up to `length` characters around the first place where any of the words is, or the start of the
 * text when none is.
 */
export function previewAround(
  content: string,
  words: string[],
  length: number,
): { preview: string; truncated: boolean } {
  const text = content.normalize('NFC');
  const folded = fold(text);
  const found = words.map((word) => folded.indexOf(word)).filter((index) => index !== -1);
  // Split by code point so that an emoji is never cut in half.
  const characters = Array.from(text);

  // Lower case can be longer ("İ"), so count characters until their lower case reaches the match.
  let match = 0;
  let foldedLength = 0;
  for (const target = found.length > 0 ? Math.min(...found) : 0; match < characters.length; match++) {
    foldedLength += characters[match]!.toLowerCase().length;
    if (foldedLength > target) break;
  }
  // Near the end, show more of the text before the match instead of a short preview.
  const start = Math.max(0, Math.min(match - CONTEXT_BEFORE, characters.length - length));
  return {
    preview: characters.slice(start, start + length).join(''),
    truncated: characters.length > length,
  };
}

/** The same Korean text can arrive composed or decomposed (macOS), so both must match. */
function fold(text: string): string {
  return text.normalize('NFC').toLowerCase();
}
