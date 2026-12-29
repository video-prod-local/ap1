import { db } from '../../providers/jsonDb.ts';

// ============================================================================
// CharacterRepository — coleção `characters` do arquivo JSON (biblioteca global
// de personagens reutilizáveis entre projetos).
// ============================================================================

const COLLECTION = 'characters';

export interface CharacterRecord {
  characterId: string;
  userId: string;
  name: string;
  description: string;
  refAssetIds: string[];
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  version: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

export default class CharacterRepository {
  static create(record: CharacterRecord): CharacterRecord {
    return db.insert<CharacterRecord>(COLLECTION, record);
  }

  static getOneForUser(userId: string, characterId: string): CharacterRecord | null {
    const doc = db.all<CharacterRecord>(COLLECTION).find((item) => item.characterId === characterId);
    if (!doc || doc.deletedAt || doc.userId !== userId) return null;
    return doc;
  }

  static listForUser(userId: string): CharacterRecord[] {
    return db
      .all<CharacterRecord>(COLLECTION)
      .filter((doc) => doc.userId === userId && !doc.deletedAt)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }

  static update(userId: string, characterId: string, patch: Partial<CharacterRecord>): CharacterRecord | null {
    return db.update<CharacterRecord>(
      COLLECTION,
      (doc) => doc.characterId === characterId && doc.userId === userId,
      (doc) => ({ ...doc, ...patch, updatedAt: nowIso(), version: doc.version + 1 }),
    );
  }

  static softDelete(userId: string, characterId: string): CharacterRecord | null {
    const existing = CharacterRepository.getOneForUser(userId, characterId);
    if (!existing) return null;
    return CharacterRepository.update(userId, characterId, { deletedAt: nowIso() });
  }
}
