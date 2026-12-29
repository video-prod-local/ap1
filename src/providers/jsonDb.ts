import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DB_SCHEMA_VERSION } from '../constants/localUser.ts';
import { dataFilePath } from '../helpers/paths.ts';

// ============================================================================
// JsonDatabase — persistência local em ARQUIVO JSON (sem banco instalado).
//  • Uso único na máquina do cliente (1 usuário) → sem servidor de banco.
//  • Estrutura: { schemaVersion, collections: { [nome]: Documento[] } }.
//  • Escrita atômica: grava em `.tmp` e renomeia por cima (write serializado).
//  • Mutations são síncronas em memória; persistem em background (save()).
//  • Em testes: DATA_FILE=":memory:" (não toca no disco).
// ============================================================================

interface DbFile {
  schemaVersion: number;
  collections: Record<string, unknown[]>;
}

export class JsonDatabase {
  private data: DbFile | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingWrite = false;

  private get file(): string {
    return dataFilePath();
  }

  private get isMemory(): boolean {
    return this.file === ':memory:';
  }

  private ensure(): DbFile {
    if (!this.data) this.load();
    return this.data as DbFile;
  }

  /** Carrega o arquivo do disco (ou cria vazio). Idempotente até reset(). */
  load(): void {
    if (this.data) return;
    if (this.isMemory) {
      this.data = { schemaVersion: DB_SCHEMA_VERSION, collections: {} };
      return;
    }
    const file = this.file;
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<DbFile>;
        this.data = {
          schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : DB_SCHEMA_VERSION,
          collections: parsed.collections && typeof parsed.collections === 'object' ? parsed.collections : {},
        };
        return;
      } catch (error) {
        // Arquivo corrompido: preserva uma cópia e começa vazio (não derruba o boot).
        const backup = `${file}.corrupt-${Date.now()}`;
        try {
          renameSyncSafe(file, backup);
        } catch {
          /* ignora */
        }
        console.error(`[db] arquivo JSON inválido (${(error as Error).message}). Backup em ${backup}; iniciando vazio.`);
      }
    }
    this.data = { schemaVersion: DB_SCHEMA_VERSION, collections: {} };
    mkdirSync(path.dirname(file), { recursive: true });
    this.save();
  }

  /** Zera todas as coleções (usado em testes). */
  reset(): void {
    this.data = { schemaVersion: DB_SCHEMA_VERSION, collections: {} };
    this.save();
  }

  private collection<T>(name: string): T[] {
    const data = this.ensure();
    let list = data.collections[name];
    if (!list) {
      list = [];
      data.collections[name] = list;
    }
    return list as unknown as T[];
  }

  all<T>(name: string): T[] {
    return this.collection<T>(name);
  }

  insert<T extends object>(name: string, doc: T): T {
    this.collection<T>(name).push(doc);
    this.save();
    return doc;
  }

  /** Aplica `updater` ao primeiro documento que casar com `predicate`. */
  update<T extends object>(name: string, predicate: (doc: T) => boolean, updater: (doc: T) => T): T | null {
    const list = this.collection<T>(name);
    const index = list.findIndex(predicate);
    if (index === -1) return null;
    const current = list[index] as T;
    const next = updater(current);
    list[index] = next;
    this.save();
    return next;
  }

  remove<T>(name: string, predicate: (doc: T) => boolean): number {
    const list = this.collection<T>(name);
    let removed = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (predicate(list[i] as T)) {
        list.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) this.save();
    return removed;
  }

  /** Agenda a persistência (serializada). Não lança: falha de disco vai para o log. */
  save(): void {
    if (this.isMemory) return;
    if (this.pendingWrite) return;
    this.pendingWrite = true;
    this.writeChain = this.writeChain.then(async () => {
      this.pendingWrite = false;
      await this.writeNow();
    });
  }

  /** Espera todas as gravações pendentes (usar em shutdown e testes). */
  async flush(): Promise<void> {
    await this.writeChain;
  }

  private async writeNow(): Promise<void> {
    if (!this.data || this.isMemory) return;
    const file = this.file;
    const tmp = `${file}.tmp`;
    const json = JSON.stringify(this.data, null, 2);
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(tmp, json, 'utf-8');
      await rename(tmp, file);
    } catch (error) {
      // Fallback (ex.: antivírus segurando o rename no Windows): escrita direta.
      try {
        await writeFile(file, json, 'utf-8');
      } catch (fallbackError) {
        console.error('[db] falha ao salvar arquivo JSON:', (fallbackError as Error).message, (error as Error).message);
      }
    }
  }
}

function renameSyncSafe(from: string, to: string): void {
  renameSync(from, to);
}

export const db = new JsonDatabase();
export default db;
