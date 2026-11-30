import { changeComposerPhrases, parseComposerPhrases } from "@rakazo/core";

function storageKey(userId: string) {
  return `rakazo.composerPhrases.v1.${encodeURIComponent(userId)}`;
}

export function readComposerPhrases(userId: string): readonly string[] {
  try {
    return parseComposerPhrases(localStorage.getItem(storageKey(userId)));
  } catch {
    return [];
  }
}

export function updateComposerPhrases(
  userId: string,
  phrase: string,
  remove: boolean,
): readonly string[] | null {
  try {
    const key = storageKey(userId);
    const next = changeComposerPhrases(
      parseComposerPhrases(localStorage.getItem(key)),
      phrase,
      remove,
    );
    localStorage.setItem(key, JSON.stringify(next));
    return next;
  } catch {
    return null;
  }
}
