// Remove campos internos antes de retornar pela API (UUID de negócio é o único
// identificador público). Mantido como helper para o padrão do AUTOMATIZE.
export function toPublicDoc<T>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  const { _id: _mongoId, __v: _mongoV, ...rest } = doc as Record<string, unknown>;
  return rest as T;
}

export function toPublicDocs<T>(docs: T[]): T[] {
  return docs.map((doc) => toPublicDoc(doc));
}
