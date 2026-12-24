/** The same Korean text can arrive composed or decomposed (macOS), so both must match. */
export function normalize(text: string): string {
  return text.normalize('NFC').trim();
}
