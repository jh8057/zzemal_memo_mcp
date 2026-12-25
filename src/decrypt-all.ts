/**
 * Decrypts records one by one, so that a damaged one does not hide all the others.
 * Skips nulls, which are records deleted since their ids were read.
 */
export function decryptAll<R extends { id: string }, T>(
  records: (R | null)[],
  decrypt: (record: R) => T,
): { found: T[]; unreadable: string[] } {
  const found: T[] = [];
  const unreadable: string[] = [];
  for (const record of records) {
    if (record === null) continue;
    try {
      found.push(decrypt(record));
    } catch {
      unreadable.push(record.id);
    }
  }
  return { found, unreadable };
}
