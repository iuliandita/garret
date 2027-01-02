// app/ui/src/word-at.ts
// The word around one offset in a run of text, for "add this to the
// dictionary". Pure: takes a string and an offset, answers a range in it.
//
// A WORD IS LETTERS, MARKS AND THE APOSTROPHES INSIDE A NAME. Digits are not
// spelled and the checker never underlines them; a hyphen ends a word because
// enchant checks each side of one on its own, so "half-remembered" added whole
// would sit in the list and both halves would stay underlined. The two
// apostrophes (U+0027, U+2019) are kept only BETWEEN letters -- "O'Neil" and
// "d'Artagnan" are one word to the checker, a trailing quote is not.

const LETTER = /\p{L}/u;
const MARK = /\p{M}/u;
// Both written as escapes: the string guard reads a bare quote in a regex
// as the start of a sentence.
const APOSTROPHE = /[\u0027\u2019]/;

/** The start of the character `at` falls in: a rare letter takes two offsets,
 *  and neither half is a letter by itself. */
function startOf(text: string, at: number): number {
  const before = text.codePointAt(at - 1);
  return before !== undefined && before > 0xffff ? at - 1 : at;
}

/** The character at `at`, which must be where one starts. */
function charAt(text: string, at: number): string {
  const code = text.codePointAt(at);
  return code === undefined ? "" : String.fromCodePoint(code);
}

/** A letter, or a mark that belongs to one. An emoji carries a mark as well,
 *  and that one is no part of the word beside it. */
function letterAt(text: string, at: number): boolean {
  let start = at;
  while (start > 0 && MARK.test(charAt(text, start))) start = startOf(text, start - 1);
  return LETTER.test(charAt(text, start));
}

/** Whether `at` is part of a word given its neighbours: a letter, or an
 *  apostrophe with a letter on both sides. */
function wordCharAt(text: string, at: number): boolean {
  if (letterAt(text, at)) return true;
  const ch = text[at];
  if (ch === undefined || !APOSTROPHE.test(ch)) return false;
  return letterAt(text, startOf(text, at - 1)) && letterAt(text, at + 1);
}

export interface WordRange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/** The word touching `offset` -- the one it is inside, or the one it sits at
 *  the end of, which is where a caret rests after typing it. Null when there
 *  is no letter on either side. */
export function wordAround(text: string, offset: number): WordRange | null {
  let at = startOf(text, offset);
  if (!wordCharAt(text, at)) {
    at = startOf(text, at - 1);
    if (!wordCharAt(text, at)) return null;
  }
  let from = at;
  for (let before = from; wordCharAt(text, before); before = startOf(text, before - 1)) from = before;
  let to = at;
  while (wordCharAt(text, to)) to += charAt(text, to).length;
  return { from, to, text: text.slice(from, to) };
}

/** Whether a selection's text is exactly one word, which is the only thing
 *  the dictionary control offers to add. Surrounding whitespace is forgiven
 *  because a double-click in WebKit selects the trailing space with the word. */
export function isOneWord(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  const range = wordAround(trimmed, 0);
  return range !== null && range.from === 0 && range.to === trimmed.length;
}
