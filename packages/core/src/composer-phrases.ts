export const COMPOSER_PHRASE_MAX_LENGTH = 240;

export function parseComposerPhrases(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    return [
      ...new Set(
        values.filter(
          (value): value is string =>
            typeof value === "string" &&
            value.trim().length > 0 &&
            value.length <= COMPOSER_PHRASE_MAX_LENGTH,
        ),
      ),
    ];
  } catch {
    return [];
  }
}

/** `null` within the list is the management entry shown at the top-level `/` menu. */
export function composerPhraseOptions(
  phrases: readonly string[],
  slashQuery: string | null,
): Array<string | null> {
  if (slashQuery === null) return [];
  const query = slashQuery.trim().toLowerCase();
  if (!query) return [null];
  return phrases.filter((phrase) => phrase.toLowerCase().includes(query)).slice(0, 5);
}

export function changeComposerPhrases(
  phrases: readonly string[],
  rawPhrase: string,
  remove: boolean,
): readonly string[] {
  const phrase = rawPhrase.trim();
  if (!phrase || phrase.length > COMPOSER_PHRASE_MAX_LENGTH) return phrases;
  if (remove) return phrases.filter((saved) => saved !== phrase);
  return phrases.includes(phrase) ? phrases : [phrase, ...phrases];
}
