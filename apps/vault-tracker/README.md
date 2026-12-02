# 🛡️ Vault Tracker v1.2.0

**Zero-Trust. Zero-Knowledge. 100% Private.**

Vault Tracker is a premium, decentralized productivity suite designed for users who refuse to compromise on privacy. Built with a "Security-First" philosophy, it transforms your browser into a high-performance encryption engine where your notes, tasks, and habits are sealed with military-grade AES-256-GCM.

### 🌐 The Vault Ecosystem
Experience the full suite or use focused mini-apps for specific workflows:
- **[Vault Tracker](https://nrupala.github.io/vault-tracker/)** (Parent App)
- **[Vault Tasks](https://nrupala.github.io/vault-tasks/)** (Tasks & Calendar)
- **[Vault Notes](https://nrupala.github.io/vault-notes/)** (Notes & Research)
- **[Vault Habits](https://nrupala.github.io/vault-habits/)** (Habits & Streaks)
- **[Vault Ledger](https://nrupala.github.io/vault-ledger/)** (Finance & Budget)

![Vault Tracker Icon](public/icon-512.png)

## ✨ Feature highlights
- **📱 Mobile Maturity**: High-fidelity PWA support with `viewport-fit=cover` for iOS/Android notch support and standalone native builds.
- **🔄 Universal Data Import**: Seamlessly import data from **JSON**, **Plain Text**, and **iCalendar (.ics)** formats directly into your encrypted vaults.
- **🔢 Version Tracking**: The version shown in-app is injected from `package.json` at build time and gate-checked against the native `versionName`, so it always matches the installed release.

## 🔒 The Zero-Trust Model
Vault Tracker operates on a **Local-Only** data persistence model:
1. **No Backend**: Your data never touches a server.
2. **PBKDF2 Derivation**: Your master password is used to derive a local encryption key (600,000 iterations).
3. **AES-GCM Encryption**: Every item payload is encrypted *before* it hits the storage layer. Routing and UI metadata is not encrypted - see the correspondence note below.
4. **Local Storage**: Data is saved locally in SQLite (SQLCipher-encrypted file on Android; jeep-sqlite on web), with the legacy IndexedDB store kept as the migration source and fallback - see the storage-standard note below.

**Storage standard (decided 2026-10-18):** This app stores its data in SQLite with SQLCipher (since v1.2.0; migrated from IndexedDB (Dexie.js)) — the whole database file is encrypted with AES-256 under a device key held in the phone's Keystore, and every item payload is additionally sealed with AES-256-GCM under keys derived from your master password; no key ever leaves your device. Existing installs migrate their IndexedDB data automatically on first launch of v1.2.0 — a rescue snapshot is taken first and the copy is verified before the switch; the old data is left untouched as a fallback for this release. Zero-knowledge throughout: we never hold your keys or your data.

### Documentation correspondence (2026-12-01)

Checked against the code in this repo (AppDocStudio Gate 49/50 pass):

- **Plaintext metadata.** Item payloads are AES-256-GCM encrypted, but vault
  name, item type, timestamps, priority, flag, colour and tags, and the whole
  settings row, are stored unencrypted (storage codec row mapping).
- **Export is plaintext.** The sidebar Export writes decrypted JSON/CSV/TXT.
  The encrypted path is the separate password-protected backup file
  (.vtbackup: AES-256-GCM under a key derived with PBKDF2-SHA-256 at
  600,000 iterations from a backup passphrase).
- **Service-worker rule.** The PWA service worker carries a NetworkFirst
  runtime rule for /api/ URLs; the app calls no API. Vestigial surface,
  flagged for removal in a build pass.
- **Electron bridge and version texts.** The Electron preload exposes only
  `vaultDesktop` = { platform, version }. Its version text (2.1.0) and the
  Electron window title (v2.1) do not match the shipped app version
  (package.json, 1.2.1); the version gate script covers src/ only. Flagged
  for a build-lane fix.
- **Retention settings are storage, not behaviour.** The About screen's
  history-limit setting is not applied (item history is capped at 5 in
  code), the retention purge is never invoked by any screen, and the
  auto-archive branch only logs. Documented here as known dead surface.
- **Unproven claims left unchanged.** "100% Private", the Sovereign Sync
  cloud-provider text, and "No voice data ever leaves your device" are not
  proven by this code (no sync implementation exists; the web build loads
  Google Fonts and web dictation uses the browser's speech service, as the
  privacy page states). They remain as written pending a product decision
  and are recorded as blocking findings in the fix record.


## 🛠️ Tech Stack
- **Frontend**: React 19, TypeScript, Vite
- **Styling**: Vanilla CSS, Framer Motion (Animations)
- **Engine**: Web Crypto API, SQLite + SQLCipher (family standard, landed in v1.2.0)
- **Tooling**: Capacitor (Mobile), Vitest (Tests)

---
Copyright © 2026 Nrupal Akolkar. Open edition licensed under the Apache License 2.0 — see [LICENSING.md](../../LICENSING.md).


### Data Import Formats

Vault Tracker supports importing data in JSON and CSV formats.

#### CSV Format
The first row must be a header. Supported columns:
- **type**: task, note, habit, or expense (defaults to note)
- **title**: The main heading of the item
- **content** or **description**: Detailed text
- **date** or **duedate**: ISO string or numeric timestamp
- **priority**: low, medium, high, critical
- **tags**: Semicolon-separated tags (e.g. "work;urgent")

**Example Tasks CSV:**
```csv
type,title,description,priority,tags
task,Buy Milk,Gallon of organic milk,high,personal;store
task,Code Review,Review UI PR,critical,work
```

#### JSON Format
Must be an array of objects.
```json
[
  {
    "type": "note",
    "payload": { "title": "My Note", "content": "Sample content" },
    "tags": ["sync"]
  }
]
```
