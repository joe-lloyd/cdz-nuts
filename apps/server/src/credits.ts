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
 * Every artist a credit names, in credit order, each once.
 *
 * Each lookup in `lookups` looks one name up as it is, with no guessing at a
 * lead name: a guess would turn "Opeth & Steven Wilson" into Opeth alone. They
 * are tried in order, whole credit then its parts, and the first that names
 * anyone wins. So the catalogue's own Opeth and Steven Wilson come before a
 * library page made for the combined credit.
 */
export function creditArtistIds(
  credit: string | null | undefined,
  ...lookups: ((name: string) => string | null)[]
): string[] {
  const whole = String(credit ?? '').trim();
  if (!whole) return [];
  const parts = whole.split(JOINERS).map((part) => part.trim()).filter(Boolean);
  for (const exact of lookups) {
    const hit = exact(whole);
    if (hit) return [hit];
    const ids = parts.map(exact).filter((id): id is string => Boolean(id));
    if (ids.length) return [...new Set(ids)];
  }
  return [];
}
