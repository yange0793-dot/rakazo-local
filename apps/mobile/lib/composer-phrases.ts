import { changeComposerPhrases, parseComposerPhrases } from "@rakazo/core";
import { Directory, File, Paths } from "expo-file-system";
import type { ComposerDraftScope } from "./composer-draft";

type Owner = Pick<ComposerDraftScope, "apiBase" | "userId">;

function directory(owner: Owner) {
  return new Directory(Paths.document, "composer-phrases-v1", encodeURIComponent(owner.apiBase));
}

function files(owner: Owner) {
  const folder = directory(owner);
  const name = `user-${encodeURIComponent(owner.userId)}.json`;
  return { folder, saved: new File(folder, name), pending: () => new File(folder, `${name}.tmp`) };
}

function read(saved: File) {
  return parseComposerPhrases(saved.exists ? saved.textSync() : null);
}

export function readComposerPhrases(owner: Owner): readonly string[] {
  try {
    const { saved, pending } = files(owner);
    return read(saved.exists ? saved : pending());
  } catch {
    return [];
  }
}

export function updateComposerPhrases(
  owner: Owner,
  phrase: string,
  remove: boolean,
): readonly string[] | null {
  try {
    const { folder, saved, pending } = files(owner);
    // Keep a complete copy if native replacement was interrupted after deleting the old file.
    if (!saved.exists) {
      const recovered = pending();
      if (recovered.exists) recovered.moveSync(saved, { overwrite: true });
    }
    const next = changeComposerPhrases(read(saved), phrase, remove);
    folder.create({ intermediates: true, idempotent: true });
    const replacement = pending();
    replacement.create({ overwrite: true });
    replacement.writeSync(JSON.stringify(next));
    replacement.moveSync(saved, { overwrite: true });
    return next;
  } catch {
    return null;
  }
}
