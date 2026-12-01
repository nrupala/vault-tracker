// Copyright (c) 2026 Nrupal Akolkar
// SPDX-License-Identifier: Apache-2.0

/**
 * Storage backends behind one interface.
 *
 * Two implementations of the same record-level operations:
 *  - SqliteStoreBackend — the v1.2.0 engine. On Android the database file is
 *    encrypted with SQLCipher (capacitor.config.ts sets androidIsEncryption);
 *    the file passphrase is a per-device random secret the app generates once
 *    and hands to the plugin, which stores it in EncryptedSharedPreferences
 *    wrapped by an Android Keystore master key. It is NEVER derived from a
 *    vault password — the file must open before any vault unlocks — and the
 *    plugin's published default passphrase is never accepted: the secret is
 *    ensured to exist BEFORE the first connection (see open()).
 *    On web the same plugin runs on jeep-sqlite (sql.js WASM persisted to
 *    IndexedDB). The plugin offers no file encryption on web; the per-vault
 *    AES-GCM payload sealing remains the wall there, exactly as with Dexie.
 *  - DexieStoreBackend — the legacy IndexedDB store (./legacyDb). It is the
 *    migration source and the fallback binding if migration cannot be
 *    verified, so a failed upgrade never strands data.
 *
 * Records cross this interface as the decoded types from ./types; all SQL
 * and base64 conversion lives in the SQLite backend + ./codec.
 */
import { Capacitor } from '@capacitor/core';
import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite';
import { legacyDb, legacyRescueGet, legacyRescuePut } from '../legacyDb';
import {
  decodeBinaryJson,
  encodeBinaryJson,
  itemToRow,
  rowToItem,
  rowToSettings,
  rowToVault,
  settingsToRow,
  vaultToRow,
  type SqlRow,
} from './codec';
import type { EncryptedItem, RescueEntry, TableName, Vault, VaultSettings } from './types';

export const MAIN_DB_NAME = 'vault_tracker';
export const RESCUE_DB_NAME = 'vault_rescue';
export const MIGRATION_META_KEY = 'storage_migration_v1';

/** Shown in the UI when the storage upgrade could not be completed. */
export const STORAGE_FALLBACK_MESSAGE =
  'The storage upgrade could not be completed. Your data is safe: nothing was changed and the app is using your previous storage. Restart the app to try again.';

export interface StoreCounts {
  vaults: number;
  items: number;
  settings: number;
}

export interface StoreBackend {
  readonly kind: 'sqlite' | 'dexie';
  // Vaults
  /** Return the vault with this id, or undefined when this backend has none. */
  getVault(id: string): Promise<Vault | undefined>;
  /** Insert a new vault record into this backend. */
  addVault(vault: Vault): Promise<void>;
  /** Write a vault record into this backend, replacing any record with the same id. */
  putVault(vault: Vault): Promise<void>;
  /** Write many vault records into this backend in one call. */
  bulkPutVaults(rows: Vault[]): Promise<void>;
  /** Apply partial changes to a vault in this backend; returns 1 when the vault existed, else 0 (Dexie backend: the underlying update count). */
  updateVault(id: string, changes: Partial<Vault>): Promise<number>;
  /** Delete the vault with this id from this backend. */
  deleteVault(id: string): Promise<void>;
  /** Return every vault stored in this backend. */
  allVaults(): Promise<Vault[]>;
  // Items
  /** Return the item with this id, or undefined when this backend has none. */
  getItem(id: string): Promise<EncryptedItem | undefined>;
  /** Insert a new item record into this backend. */
  addItem(item: EncryptedItem): Promise<void>;
  /** Write an item record into this backend, replacing any record with the same id. */
  putItem(item: EncryptedItem): Promise<void>;
  /** Write many item records into this backend in one call. */
  bulkPutItems(rows: EncryptedItem[]): Promise<void>;
  /** Apply partial changes to an item in this backend; returns 1 when the item existed, else 0 (Dexie backend: the underlying update count). */
  updateItem(id: string, changes: Partial<EncryptedItem>): Promise<number>;
  /** Delete the item with this id from this backend. */
  deleteItem(id: string): Promise<void>;
  /** Return every item stored in this backend. */
  allItems(): Promise<EncryptedItem[]>;
  /** Return every item belonging to the given vault. */
  itemsByVault(vaultId: string): Promise<EncryptedItem[]>;
  /** Count the items belonging to the given vault. */
  countItemsByVault(vaultId: string): Promise<number>;
  /** Delete every item belonging to the given vault; returns the number deleted. */
  deleteItemsByVault(vaultId: string): Promise<number>;
  // Settings
  /** Return the settings record with this id, or undefined when this backend has none. */
  getSettings(id: string): Promise<VaultSettings | undefined>;
  /** Insert a new settings record into this backend. */
  addSettings(settings: VaultSettings): Promise<void>;
  /** Write a settings record into this backend, replacing any record with the same id. */
  putSettings(settings: VaultSettings): Promise<void>;
  /** Return every settings record stored in this backend. */
  allSettings(): Promise<VaultSettings[]>;
  // Generic helpers used by the facade's where()/collection emulation
  /** Return the records from a table whose field equals the given value. */
  selectWhere(table: TableName, field: string, value: unknown): Promise<unknown[]>;
  /** Delete records by id from a table; returns the number deleted. */
  deleteByIds(table: TableName, ids: string[]): Promise<number>;
  // Bulk state
  /** Count the records stored in this backend. */
  counts(): Promise<StoreCounts>;
  /** Delete every record in this backend. */
  clearAll(): Promise<void>;
  /** Run a callback inside a transaction over the named tables on this backend. */
  transaction<T>(mode: string, tables: TableName[], cb: () => Promise<T>): Promise<T>;
  // Migration marker (SQLite backend persists it; Dexie backend has none)
  /** Read a meta value by key; returns null when this backend holds none. */
  getMeta(key: string): Promise<string | null>;
  /** Store a meta value under a key. */
  setMeta(key: string, value: string): Promise<void>;
  // Rescue snapshot jar
  /** Write a rescue snapshot entry to this backend's snapshot jar. */
  rescuePut(entry: RescueEntry): Promise<void>;
  /** Read a rescue snapshot entry from this backend's snapshot jar by id. */
  rescueGet(id: string): Promise<RescueEntry | undefined>;
}

// ---------------------------------------------------------------------------
// Binding + status registry. The facade resolves every call through the
// active backend; init (../db) flips the binding to SQLite only after the
// migration has been verified.
// ---------------------------------------------------------------------------

export interface StorageStatus {
  backend: 'sqlite' | 'dexie';
  error: string | null;
}

let status: StorageStatus = { backend: 'dexie', error: null };
const statusListeners = new Set<(s: StorageStatus) => void>();

export function getStorageStatus(): StorageStatus {
  return status;
}

export function setStorageStatus(next: StorageStatus): void {
  status = next;
  for (const fn of statusListeners) fn(status);
}

export function subscribeStorageStatus(fn: (s: StorageStatus) => void): () => void {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

let dexieBackend: DexieStoreBackend | null = null;
let activeBackend: StoreBackend | null = null;

export function getDexieBackend(): DexieStoreBackend {
  if (!dexieBackend) dexieBackend = new DexieStoreBackend();
  return dexieBackend;
}

export function getActiveBackend(): StoreBackend {
  if (!activeBackend) activeBackend = getDexieBackend();
  return activeBackend;
}

export function setActiveBackend(backend: StoreBackend): void {
  activeBackend = backend;
}

// ---------------------------------------------------------------------------
// Dexie backend — thin delegation to the legacy store.
// ---------------------------------------------------------------------------

export class DexieStoreBackend implements StoreBackend {
  readonly kind = 'dexie' as const;

  /** Return the vault with this id, or undefined when this backend has none. */
  async getVault(id: string) { return legacyDb.vaults.get(id); }
  /** Insert a new vault record into this backend. */
  async addVault(vault: Vault) { await legacyDb.vaults.add(vault); }
  /** Write a vault record into this backend, replacing any record with the same id. */
  async putVault(vault: Vault) { await legacyDb.vaults.put(vault); }
  /** Write many vault records into this backend in one call. */
  async bulkPutVaults(rows: Vault[]) { if (rows.length) await legacyDb.vaults.bulkPut(rows); }
  /** Apply partial changes to a vault in this backend; returns 1 when the vault existed, else 0 (Dexie backend: the underlying update count). */
  async updateVault(id: string, changes: Partial<Vault>) { return legacyDb.vaults.update(id, changes); }
  /** Delete the vault with this id from this backend. */
  async deleteVault(id: string) { await legacyDb.vaults.delete(id); }
  /** Return every vault stored in this backend. */
  async allVaults() { return legacyDb.vaults.toArray(); }

  /** Return the item with this id, or undefined when this backend has none. */
  async getItem(id: string) { return legacyDb.items.get(id); }
  /** Insert a new item record into this backend. */
  async addItem(item: EncryptedItem) { await legacyDb.items.add(item); }
  /** Write an item record into this backend, replacing any record with the same id. */
  async putItem(item: EncryptedItem) { await legacyDb.items.put(item); }
  /** Write many item records into this backend in one call. */
  async bulkPutItems(rows: EncryptedItem[]) { if (rows.length) await legacyDb.items.bulkPut(rows); }
  /** Apply partial changes to an item in this backend; returns 1 when the item existed, else 0 (Dexie backend: the underlying update count). */
  async updateItem(id: string, changes: Partial<EncryptedItem>) { return legacyDb.items.update(id, changes); }
  /** Delete the item with this id from this backend. */
  async deleteItem(id: string) { await legacyDb.items.delete(id); }
  /** Return every item stored in this backend. */
  async allItems() { return legacyDb.items.toArray(); }
  /** Return every item belonging to the given vault. */
  async itemsByVault(vaultId: string) { return legacyDb.items.where('vaultId').equals(vaultId).toArray(); }
  /** Count the items belonging to the given vault. */
  async countItemsByVault(vaultId: string) { return legacyDb.items.where('vaultId').equals(vaultId).count(); }
  /** Delete every item belonging to the given vault; returns the number deleted. */
  async deleteItemsByVault(vaultId: string) { return legacyDb.items.where('vaultId').equals(vaultId).delete(); }

  /** Return the settings record with this id, or undefined when this backend has none. */
  async getSettings(id: string) { return legacyDb.settings.get(id); }
  /** Insert a new settings record into this backend. */
  async addSettings(settings: VaultSettings) { await legacyDb.settings.add(settings); }
  /** Write a settings record into this backend, replacing any record with the same id. */
  async putSettings(settings: VaultSettings) { await legacyDb.settings.put(settings); }
  /** Return every settings record stored in this backend. */
  async allSettings() { return legacyDb.settings.toArray(); }

  /** Return the records from a table whose field equals the given value. */
  async selectWhere(table: TableName, field: string, value: unknown) {
    return legacyDb.table(table).where(field).equals(value as never).toArray();
  }
  /** Delete records by id from a table; returns the number deleted. */
  async deleteByIds(table: TableName, ids: string[]) {
    if (!ids.length) return 0;
    await legacyDb.table(table).bulkDelete(ids);
    return ids.length;
  }
  /** Count the records stored in this backend. */
  async counts(): Promise<StoreCounts> {
    return {
      vaults: await legacyDb.vaults.count(),
      items: await legacyDb.items.count(),
      settings: await legacyDb.settings.count(),
    };
  }
  /** Delete every record in this backend. */
  async clearAll() {
    await legacyDb.transaction('rw', legacyDb.vaults, legacyDb.items, legacyDb.settings, async () => {
      await legacyDb.vaults.clear();
      await legacyDb.items.clear();
      await legacyDb.settings.clear();
    });
  }
  /** Run a callback inside a transaction over the named tables on this backend. */
  async transaction<T>(mode: string, tables: TableName[], cb: () => Promise<T>): Promise<T> {
    const dexieTables = tables.map((t) => legacyDb.table(t));
    return legacyDb.transaction(mode as 'rw', dexieTables, cb);
  }
  /** Read a meta value by key; returns null when this backend holds none. */
  async getMeta(_key: string): Promise<string | null> { return null; }
  /** Store a meta value under a key. */
  async setMeta(_key: string, _value: string): Promise<void> { /* marker lives in SQLite only */ }
  /** Write a rescue snapshot entry to this backend's snapshot jar. */
  async rescuePut(entry: RescueEntry) { await legacyRescuePut(entry); }
  /** Read a rescue snapshot entry from this backend's snapshot jar by id. */
  async rescueGet(id: string) { return legacyRescueGet(id); }
}

// ---------------------------------------------------------------------------
// SQLite backend
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  salt BLOB NOT NULL,
  challengeCiphertext BLOB NOT NULL,
  challengeNonce BLOB NOT NULL,
  createdAt INTEGER NOT NULL,
  keyVersion INTEGER,
  dekWrappedByPassword BLOB,
  dekPasswordNonce BLOB,
  dekWrappedByRecovery BLOB,
  dekRecoveryNonce BLOB,
  recoverySalt BLOB
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  vaultId TEXT NOT NULL,
  type TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  priority TEXT NOT NULL,
  isFlagged INTEGER NOT NULL,
  color TEXT,
  tags TEXT NOT NULL,
  encryptedPayload BLOB NOT NULL,
  nonce BLOB NOT NULL,
  v INTEGER NOT NULL,
  history TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_vaultId ON items(vaultId);
CREATE INDEX IF NOT EXISTS idx_items_type ON items(type);
CREATE INDEX IF NOT EXISTS idx_items_createdAt ON items(createdAt);
CREATE INDEX IF NOT EXISTS idx_items_updatedAt ON items(updatedAt);
CREATE INDEX IF NOT EXISTS idx_items_priority ON items(priority);
CREATE INDEX IF NOT EXISTS idx_items_isFlagged ON items(isFlagged);
CREATE INDEX IF NOT EXISTS idx_items_color ON items(color);
CREATE TABLE IF NOT EXISTS settings (
  id TEXT PRIMARY KEY,
  historyLimit INTEGER NOT NULL,
  retentionDays INTEGER NOT NULL,
  autoArchiveCompleted INTEGER NOT NULL,
  archiveAfterDays INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const RESCUE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS backup (
  id TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  data TEXT NOT NULL
);
`;

const VAULT_COLUMNS = [
  'id', 'name', 'salt', 'challengeCiphertext', 'challengeNonce', 'createdAt',
  'keyVersion', 'dekWrappedByPassword', 'dekPasswordNonce',
  'dekWrappedByRecovery', 'dekRecoveryNonce', 'recoverySalt',
] as const;

const ITEM_COLUMNS = [
  'id', 'vaultId', 'type', 'createdAt', 'updatedAt', 'priority', 'isFlagged',
  'color', 'tags', 'encryptedPayload', 'nonce', 'v', 'history',
] as const;

const SETTINGS_COLUMNS = [
  'id', 'historyLimit', 'retentionDays', 'autoArchiveCompleted', 'archiveAfterDays',
] as const;

/** Dexie update() semantics: shallow-merge changes; undefined deletes the key. */
function applyChanges<T extends object>(record: T, changes: Partial<T>): T {
  const merged = { ...record } as Record<string, unknown>;
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged as T;
}

/** 256-bit random device secret, hex-encoded (the plugin's secret format). */
function generateDeviceSecret(): string {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export class SqliteStoreBackend implements StoreBackend {
  readonly kind = 'sqlite' as const;
  private sqlite: SQLiteConnection;
  private conn: SQLiteDBConnection | null = null;
  private rescueConn: SQLiteDBConnection | null = null;
  private txDepth = 0;

  /** Create the SQLite backend wrapper; no database is opened until open() runs. */
  constructor() {
    this.sqlite = new SQLiteConnection(CapacitorSQLite);
  }

  /**
   * Open the store. Ordering is load-bearing (DB-1 finding): on native, the
   * device secret MUST exist before the first connection, or the plugin
   * silently falls back to a published default passphrase.
   */
  async open(): Promise<void> {
    if (this.conn) return;
    const platform = Capacitor.getPlatform();

    if (platform === 'web') {
      /** Prepare the web platform: mount the jeep-sqlite element (WASM path, auto-save) when missing, then initialise the plugin's web store. There is no file encryption on web; payload sealing remains the wall. */
      await this.initWebPlatform();
    } else {
      const stored = await this.sqlite.isSecretStored();
      if (stored.result !== true) {
        /** Generate the 256-bit random device secret, hex-encoded in the plugin's secret format. */
        await this.sqlite.setEncryptionSecret(generateDeviceSecret());
      }
    }

    /** Retrieve or create the named connection (encrypted secret mode off web, no-encryption on web), open it, and return it. */
    this.conn = await this.openConnection(MAIN_DB_NAME, platform);
    await this.conn.execute(SCHEMA_SQL);
    /** Retrieve or create the named connection (encrypted secret mode off web, no-encryption on web), open it, and return it. */
    this.rescueConn = await this.openConnection(RESCUE_DB_NAME, platform);
    await this.rescueConn.execute(RESCUE_SCHEMA_SQL);
  }

  /** Prepare the web platform: mount the jeep-sqlite element (WASM path, auto-save) when missing, then initialise the plugin's web store. There is no file encryption on web; payload sealing remains the wall. */
  private async initWebPlatform(): Promise<void> {
    // jeep-sqlite is the plugin's web store: the custom element must exist in
    // the DOM (with its WASM path and auto-save enabled) before initWebStore.
    // Honest posture: there is NO file encryption on web — payload sealing
    // under each vault's password-derived key remains the wall, as with Dexie.
    if (!document.querySelector('jeep-sqlite')) {
      const { defineCustomElements } = await import('jeep-sqlite/loader');
      defineCustomElements(window);
      const el = document.createElement('jeep-sqlite');
      el.setAttribute('wasm-path', new URL('assets', document.baseURI).href);
      el.setAttribute('auto-save', 'true');
      document.body.appendChild(el);
    }
    await this.sqlite.initWebStore();
  }

  /** Retrieve or create the named connection (encrypted secret mode off web, no-encryption on web), open it, and return it. */
  private async openConnection(name: string, platform: string): Promise<SQLiteDBConnection> {
    const encrypted = platform !== 'web';
    const mode = encrypted ? 'secret' : 'no-encryption';
    let conn: SQLiteDBConnection;
    const existing = await this.sqlite.isConnection(name, false);
    if (existing.result) {
      conn = await this.sqlite.retrieveConnection(name, false);
    } else {
      conn = await this.sqlite.createConnection(name, false, mode, 1, false);
    }
    await conn.open();
    return conn;
  }

  /** Return the open main connection; throws when the store is not open. */
  private db(): SQLiteDBConnection {
    if (!this.conn) throw new Error('SQLite store is not open');
    return this.conn;
  }

  /** Return the open rescue connection; throws when the store is not open. */
  private rescueDb(): SQLiteDBConnection {
    if (!this.rescueConn) throw new Error('SQLite rescue store is not open');
    return this.rescueConn;
  }

  /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
  private async queryAll(sql: string, values: unknown[] = []): Promise<SqlRow[]> {
    const res = await this.db().query(sql, values);
    return (res.values ?? []) as SqlRow[];
  }

  /** Run a write statement on the main connection and return the number of changed rows. */
  private async run(sql: string, values: unknown[] = []): Promise<number> {
    /** Run a write statement on the main connection and return the number of changed rows. */
    const res = await this.db().run(sql, values, this.txDepth === 0);
    return res.changes?.changes ?? 0;
  }

  /** Write many rows into a table with one INSERT OR REPLACE set; no-op for an empty list. */
  private async executeSet(
    table: string,
    columns: readonly string[],
    rows: SqlRow[],
  ): Promise<void> {
    if (!rows.length) return;
    const placeholders = columns.map(() => '?').join(', ');
    const statement = `INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${placeholders});`;
    const set = rows.map((row) => ({
      statement,
      values: columns.map((c) => row[c] ?? null),
    }));
    /** Write many rows into a table with one INSERT OR REPLACE set; no-op for an empty list. */
    await this.db().executeSet(set, this.txDepth === 0);
  }

  /** Insert a single row into a table. */
  private async insertOne(table: string, columns: readonly string[], row: SqlRow): Promise<void> {
    const placeholders = columns.map(() => '?').join(', ');
    await this.db().run(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders});`,
      columns.map((c) => row[c] ?? null),
      this.txDepth === 0,
    );
  }

  // -- Vaults ---------------------------------------------------------------
  /** Return the vault with this id, or undefined when this backend has none. */
  async getVault(id: string) {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM vaults WHERE id = ?;', [id]);
    return rows.length ? rowToVault(rows[0]) : undefined;
  }
  /** Insert a new vault record into this backend. */
  async addVault(vault: Vault) { await this.insertOne('vaults', VAULT_COLUMNS, vaultToRow(vault)); }
  /** Write a vault record into this backend, replacing any record with the same id. */
  async putVault(vault: Vault) { await this.executeSet('vaults', VAULT_COLUMNS, [vaultToRow(vault)]); }
  /** Write many vault records into this backend in one call. */
  async bulkPutVaults(rows: Vault[]) { await this.executeSet('vaults', VAULT_COLUMNS, rows.map(vaultToRow)); }
  /** Apply partial changes to a vault in this backend; returns 1 when the vault existed, else 0 (Dexie backend: the underlying update count). */
  async updateVault(id: string, changes: Partial<Vault>): Promise<number> {
    /** Return the vault with this id, or undefined when this backend has none. */
    const existing = await this.getVault(id);
    if (!existing) return 0;
    /** Write a vault record into this backend, replacing any record with the same id. */
    await this.putVault(applyChanges(existing, changes));
    return 1;
  }
  /** Delete the vault with this id from this backend. */
  async deleteVault(id: string) { await this.run('DELETE FROM vaults WHERE id = ?;', [id]); }
  /** Return every vault stored in this backend. */
  async allVaults() {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM vaults;');
    return rows.map(rowToVault);
  }

  // -- Items ----------------------------------------------------------------
  /** Return the item with this id, or undefined when this backend has none. */
  async getItem(id: string) {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM items WHERE id = ?;', [id]);
    return rows.length ? rowToItem(rows[0]) : undefined;
  }
  /** Insert a new item record into this backend. */
  async addItem(item: EncryptedItem) { await this.insertOne('items', ITEM_COLUMNS, itemToRow(item)); }
  /** Write an item record into this backend, replacing any record with the same id. */
  async putItem(item: EncryptedItem) { await this.executeSet('items', ITEM_COLUMNS, [itemToRow(item)]); }
  /** Write many item records into this backend in one call. */
  async bulkPutItems(rows: EncryptedItem[]) { await this.executeSet('items', ITEM_COLUMNS, rows.map(itemToRow)); }
  /** Apply partial changes to an item in this backend; returns 1 when the item existed, else 0 (Dexie backend: the underlying update count). */
  async updateItem(id: string, changes: Partial<EncryptedItem>): Promise<number> {
    /** Return the item with this id, or undefined when this backend has none. */
    const existing = await this.getItem(id);
    if (!existing) return 0;
    /** Write an item record into this backend, replacing any record with the same id. */
    await this.putItem(applyChanges(existing, changes));
    return 1;
  }
  /** Delete the item with this id from this backend. */
  async deleteItem(id: string) { await this.run('DELETE FROM items WHERE id = ?;', [id]); }
  /** Return every item stored in this backend. */
  async allItems() {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM items;');
    return rows.map(rowToItem);
  }
  /** Return every item belonging to the given vault. */
  async itemsByVault(vaultId: string) {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM items WHERE vaultId = ?;', [vaultId]);
    return rows.map(rowToItem);
  }
  /** Count the items belonging to the given vault. */
  async countItemsByVault(vaultId: string) {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT COUNT(*) AS n FROM items WHERE vaultId = ?;', [vaultId]);
    return rows.length ? Number(rows[0].n) : 0;
  }
  /** Delete every item belonging to the given vault; returns the number deleted. */
  async deleteItemsByVault(vaultId: string) {
    return this.run('DELETE FROM items WHERE vaultId = ?;', [vaultId]);
  }

  // -- Settings ---------------------------------------------------------------
  /** Return the settings record with this id, or undefined when this backend has none. */
  async getSettings(id: string) {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM settings WHERE id = ?;', [id]);
    return rows.length ? rowToSettings(rows[0]) : undefined;
  }
  /** Insert a new settings record into this backend. */
  async addSettings(settings: VaultSettings) { await this.insertOne('settings', SETTINGS_COLUMNS, settingsToRow(settings)); }
  /** Write a settings record into this backend, replacing any record with the same id. */
  async putSettings(settings: VaultSettings) { await this.executeSet('settings', SETTINGS_COLUMNS, [settingsToRow(settings)]); }
  /** Return every settings record stored in this backend. */
  async allSettings() {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT * FROM settings;');
    return rows.map(rowToSettings);
  }

  // -- Generic helpers --------------------------------------------------------
  /** Return the records from a table whose field equals the given value. */
  async selectWhere(table: TableName, field: string, value: unknown): Promise<unknown[]> {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll(`SELECT * FROM ${table} WHERE ${field} = ?;`, [value]);
    if (table === 'vaults') return rows.map(rowToVault);
    if (table === 'items') return rows.map(rowToItem);
    return rows.map(rowToSettings);
  }
  /** Delete records by id from a table; returns the number deleted. */
  async deleteByIds(table: TableName, ids: string[]): Promise<number> {
    if (!ids.length) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    return this.run(`DELETE FROM ${table} WHERE id IN (${placeholders});`, ids);
  }
  /** Count the records stored in this backend. */
  async counts(): Promise<StoreCounts> {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll(
      'SELECT (SELECT COUNT(*) FROM vaults) AS v, (SELECT COUNT(*) FROM items) AS i, (SELECT COUNT(*) FROM settings) AS s;',
    );
    const row = rows[0] ?? { v: 0, i: 0, s: 0 };
    return { vaults: Number(row.v), items: Number(row.i), settings: Number(row.s) };
  }
  /** Delete every record in this backend. */
  async clearAll() {
    await this.run('DELETE FROM vaults;');
    await this.run('DELETE FROM items;');
    await this.run('DELETE FROM settings;');
  }
  /** Run a callback inside a transaction over the named tables on this backend. */
  async transaction<T>(_mode: string, _tables: TableName[], cb: () => Promise<T>): Promise<T> {
    const conn = this.db();
    if (this.txDepth > 0) return cb();
    await conn.beginTransaction();
    this.txDepth++;
    try {
      const result = await cb();
      await conn.commitTransaction();
      return result;
    } catch (e) {
      try { await conn.rollbackTransaction(); } catch { /* connection-level failure surfaces via the original error */ }
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  // -- Meta (migration marker) --------------------------------------------------
  /** Read a meta value by key; returns null when this backend holds none. */
  async getMeta(key: string): Promise<string | null> {
    /** Run a query on the main connection and return its rows (an empty list when the result carries no values). */
    const rows = await this.queryAll('SELECT value FROM meta WHERE key = ?;', [key]);
    return rows.length ? String(rows[0].value) : null;
  }
  /** Store a meta value under a key. */
  async setMeta(key: string, value: string): Promise<void> {
    await this.db().run(
      'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?);',
      [key, value],
      this.txDepth === 0,
    );
  }

  // -- Rescue jar -----------------------------------------------------------------
  /** Write a rescue snapshot entry to this backend's snapshot jar. */
  async rescuePut(entry: RescueEntry): Promise<void> {
    await this.rescueDb().run(
      'INSERT OR REPLACE INTO backup (id, timestamp, data) VALUES (?, ?, ?);',
      [entry.id, entry.timestamp, encodeBinaryJson(entry.data)],
    );
  }
  /** Read a rescue snapshot entry from this backend's snapshot jar by id. */
  async rescueGet(id: string): Promise<RescueEntry | undefined> {
    const res = await this.rescueDb().query('SELECT id, timestamp, data FROM backup WHERE id = ?;', [id]);
    const row = res.values?.[0];
    if (!row) return undefined;
    return {
      id: String(row.id),
      timestamp: Number(row.timestamp),
      data: decodeBinaryJson(String(row.data)) as RescueEntry['data'],
    };
  }
}
