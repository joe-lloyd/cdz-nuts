// The artists one credit string names, for music that carries only the string.
//
// A library file's artist tag joins its artists into one line: "Opeth, Steven
// Wilson", "Opeth & Steven Wilson", "Opeth feat. Steven Wilson". The whole line
// is tried first, so a name that contains a joiner ("Simon & Garfunkel") stays
// one artist when it is one. Otherwise each part is looked up on its own.
// "and" is not a joiner: "Florence and the Machine" would fall apart, and an
// unknown whole name split on it finds nothing true.

const JOINERS = /\s*,\s*|\s*\/\s*|\s+(?:&|feat\.?|featuring|ft\.?|with|x)\s+/i;

/**
 * Every artist a credit names, in credit order, each once. `exact` looks one
 * name up as it is, with no guessing at a lead name: a guess here would turn
 * "Opeth & Steven Wilson" into Opeth alone.
 */
export function creditArtistIds(credit: string | null | undefined, exact: (name: string) => string | null): string[] {
  const whole = String(credit ?? '').trim();
  if (!whole) return [];
  const hit = exact(whole);
  if (hit) return [hit];
  const ids = whole.split(JOINERS).map((part) => part.trim()).filter(Boolean)
    .map(exact).filter((id): id is string => Boolean(id));
  return [...new Set(ids)];
}
