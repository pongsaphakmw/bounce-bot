import { graphemeSegments } from "unicode-segmenter/grapheme";

// Thai and Lao write these vowels before the consonant they belong to.
const PREPOSED_VOWEL = /[\u0E40-\u0E44\u0EC0-\u0EC4]/;

/**
 * The last place at or before `end` where text can be cut for a person to read: never between a
 * letter and its vowel or tone mark, or inside an emoji.
 */
export function graphemeBoundary(text: string, end: number): number {
  if (end >= text.length) return text.length;
  let boundary = 0;
  for (const { index, segment } of graphemeSegments(text)) {
    if (index + segment.length > end) break;
    boundary = index + segment.length;
  }
  while (boundary > 0 && PREPOSED_VOWEL.test(text.charAt(boundary - 1))) boundary -= 1;
  return boundary;
}

/** `text.slice(0, end)` moved back to a whole character. */
export function sliceGraphemes(text: string, end: number): string {
  return text.slice(0, graphemeBoundary(text, end));
}
