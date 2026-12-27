// Text from files, map services and the assistant is untrusted (CLAUDE.md rule 7). Pure.
/** The text on one line, without control or invisible characters (bidi, zero-width, variation selectors, private use); '' when nothing is left. */
export const visibleText = (s: string): string =>
  s.replace(/[\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
