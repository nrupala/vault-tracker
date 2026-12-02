// Copyright (c) 2026 Nrupal Akolkar
// SPDX-License-Identifier: Apache-2.0

/**
 * Dexie-shaped facade over the active StoreBackend.
 *
 * The hooks (useVault / useItems / useSettings) were written against Dexie's
 * EntityTable API. This facade reproduces exactly the surface they use —
 * get / add / put / bulkPut / update / delete / toArray / where().equals()
 * collections with toArray / count / delete / and / modify, plus
 * transaction() and table() — on top of whichever backend is bound
 * (SQLite after the verified migration, legacy Dexie before it or if the
 * migration could not be verified). Every method is async, like Dexie's.
 */
import { encodeBinaryJson } from './codec';
import type { StoreBackend } from './store';
import type { TableName } from './types';

/** Returns the active backend, or a promise for it while init is running. */
export type BackendResolver = () => StoreBackend | Promise<StoreBackend>;

interface TableOps<T> {
  /** Fetch one record by id from the backend. */
  get(backend: StoreBackend, id: string): Promise<T | undefined>;
  /** Insert a new record into the backend. */
  add(backend: StoreBackend, record: T): Promise<void>;
  /** Write a record into the backend, replacing any record with the same id. */
  put(backend: StoreBackend, record: T): Promise<void>;
  /** Write many records into the backend in one call. */
  bulkPut(backend: StoreBackend, records: T[]): Promise<void>;
  /** Apply partial changes to a record by id in the backend; returns the number updated. */
  update(backend: StoreBackend, id: string, changes: Partial<T>): Promise<number>;
  /** Delete the record with this id from the backend. */
  remove(backend: StoreBackend, id: string): Promise<void>;
  /** Return every record in the backend. */
  all(backend: StoreBackend): Promise<T[]>;
}

export class FacadeCollection<T extends { id: string }> {
  /** Create this object from its backend resolver and collaborators; no storage I/O happens here. */
  constructor(
    private readonly resolve: BackendResolver,
    private readonly table: FacadeTable<T>,
    private readonly fetchRows: (backend: StoreBackend) => Promise<T[]>,
  ) {}

  /** Resolve the backend and fetch this collection's rows through it. */
  private async rows(): Promise<T[]> {
    const backend = await this.resolve();
    return this.fetchRows(backend);
  }

  /** Return the records in scope as an array, fetching them through the resolved backend. */
  async toArray(): Promise<T[]> {
    return this.rows();
  }

  /** Count the records in this collection. */
  async count(): Promise<number> {
    return (await this.rows()).length;
  }

  /** Return a new collection whose rows are this collection's rows filtered by the predicate. */
  and(predicate: (record: T) => boolean): FacadeCollection<T> {
    return new FacadeCollection<T>(this.resolve, this.table, async (backend) =>
      (await this.fetchRows(backend)).filter(predicate),
    );
  }

  /** Delete every record in this collection through the backend; returns the number deleted. */
  async delete(): Promise<number> {
    const rows = await this.rows();
    if (!rows.length) return 0;
    const backend = await this.resolve();
    return backend.deleteByIds(this.table.tableName, rows.map((r) => r.id));
  }

  /** Dexie Collection.modify: mutate each record in place; changed rows are written back. */
  async modify(mutator: (record: T) => boolean | void): Promise<number> {
    const rows = await this.rows();
    let modified = 0;
    for (const row of rows) {
      const before = encodeBinaryJson(row);
      if (mutator(row) === false) continue;
      if (encodeBinaryJson(row) !== before) {
        await this.table.put(row);
        modified++;
      }
    }
    return modified;
  }
}

export class FacadeWhereClause<T extends { id: string }> {
  /** Create this object from its backend resolver and collaborators; no storage I/O happens here. */
  constructor(
    private readonly resolve: BackendResolver,
    private readonly table: FacadeTable<T>,
    private readonly field: string,
  ) {}

  /** Return the collection of records whose bound field equals the given value. */
  equals(value: unknown): FacadeCollection<T> {
    return new FacadeCollection<T>(
      this.resolve,
      this.table,
      async (backend) =>
        (await backend.selectWhere(this.table.tableName, this.field, value)) as T[],
    );
  }
}

export class FacadeTable<T extends { id: string }> {
  /** Create this object from its backend resolver and collaborators; no storage I/O happens here. */
  constructor(
    private readonly resolve: BackendResolver,
    readonly tableName: TableName,
    private readonly ops: TableOps<T>,
  ) {}

  /** Resolve the backend for the current call. */
  private async backend(): Promise<StoreBackend> {
    return this.resolve();
  }

  /** Fetch one record by id through the resolved backend. */
  async get(id: string): Promise<T | undefined> {
    return this.ops.get(await this.backend(), id);
  }
  /** Insert a new record through the resolved backend. */
  async add(record: T): Promise<void> {
    return this.ops.add(await this.backend(), record);
  }
  /** Write a record through the resolved backend, replacing any record with the same id. */
  async put(record: T): Promise<void> {
    return this.ops.put(await this.backend(), record);
  }
  /** Write many records through the resolved backend in one call. */
  async bulkPut(records: T[]): Promise<void> {
    return this.ops.bulkPut(await this.backend(), records);
  }
  /** Apply partial changes to a record by id through the resolved backend; returns the number of records updated. */
  async update(id: string, changes: Partial<T>): Promise<number> {
    return this.ops.update(await this.backend(), id, changes);
  }
  /** Delete the record with this id through the resolved backend. */
  async delete(id: string): Promise<void> {
    return this.ops.remove(await this.backend(), id);
  }
  /** Return the records in scope as an array, fetching them through the resolved backend. */
  async toArray(): Promise<T[]> {
    return this.ops.all(await this.backend());
  }
  /** Start a where clause on the given field of this table. */
  where(field: string): FacadeWhereClause<T> {
    return new FacadeWhereClause<T>(this.resolve, this, field);
  }
  /** Return this table as a collection over all its records. */
  toCollection(): FacadeCollection<T> {
    return new FacadeCollection<T>(this.resolve, this, (backend) => this.ops.all(backend));
  }
}

export interface VaultFacade {
  vaults: FacadeTable<import('./types').Vault>;
  items: FacadeTable<import('./types').EncryptedItem>;
  settings: FacadeTable<import('./types').VaultSettings>;
  transaction(mode: string, ...args: unknown[]): Promise<unknown>;
  table(name: TableName): FacadeTable<never>;
}

/** Build the Dexie-shaped facade over a backend resolver: one table per record kind, plus transaction and table lookup. */
export function createFacade(resolve: BackendResolver): VaultFacade {
  const vaults = new FacadeTable<import('./types').Vault>(resolve, 'vaults', {
    get: (b, id) => b.getVault(id),
    add: (b, r) => b.addVault(r),
    put: (b, r) => b.putVault(r),
    bulkPut: (b, rows) => b.bulkPutVaults(rows),
    update: (b, id, changes) => b.updateVault(id, changes),
    remove: (b, id) => b.deleteVault(id),
    all: (b) => b.allVaults(),
  });
  const items = new FacadeTable<import('./types').EncryptedItem>(resolve, 'items', {
    get: (b, id) => b.getItem(id),
    add: (b, r) => b.addItem(r),
    put: (b, r) => b.putItem(r),
    bulkPut: (b, rows) => b.bulkPutItems(rows),
    update: (b, id, changes) => b.updateItem(id, changes),
    remove: (b, id) => b.deleteItem(id),
    all: (b) => b.allItems(),
  });
  const settings = new FacadeTable<import('./types').VaultSettings>(resolve, 'settings', {
    get: (b, id) => b.getSettings(id),
    add: (b, r) => b.addSettings(r),
    put: (b, r) => b.putSettings(r),
    bulkPut: async (b, rows) => { for (const r of rows) await b.putSettings(r); },
    update: async (b, id, changes) => {
      const existing = await b.getSettings(id);
      if (!existing) return 0;
      await b.putSettings({ ...existing, ...changes });
      return 1;
    },
    remove: async (b, id) => { await b.deleteByIds('settings', [id]); },
    all: (b) => b.allSettings(),
  });

  const tables: Record<TableName, FacadeTable<never>> = {
    vaults: vaults as FacadeTable<never>,
    items: items as FacadeTable<never>,
    settings: settings as FacadeTable<never>,
  };

  return {
    vaults,
    items,
    settings,
    table(name: TableName) {
      return tables[name];
    },
    async transaction(mode: string, ...args: unknown[]) {
      const cb = args[args.length - 1] as () => Promise<unknown>;
      const names = (args.slice(0, -1) as FacadeTable<never>[]).map((t) => t.tableName);
      const backend = await resolve();
      return backend.transaction(mode, names, cb);
    },
  };
}
