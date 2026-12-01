# 🚢 Deployment & Installation Guide

Vault Tracker can be deployed as an infinitely scaling static site since it has no backend.

## 🌐 Web Deployment (Vercel / Netlify / GitHub Pages)

1. **Build**: Run `npm run build`.
2. **Deploy**: Upload the `dist/` folder to your chosen host.
3. **PWA**: Once hosted, your browser will recognize the `manifest.json`. 

### iOS Installation (iPhone/iPad)
1. Open your hosted URL in **Safari**.
2. Tap the **Share** button (box with an upward arrow).
3. Select **"Add to Home Screen"**.
4. Launch "Vault" from your springboard for a standalone experience.

## 📱 Android Packaging (Capacitor)

Vault Tracker is pre-configured with Capacitor.

1. **Build Web Assets**: `npm run build`.
2. **Sync Native Projects**: `npx cap sync android`.
3. **Build APK**:
   - Open in Android Studio: `npx cap open android`.
   - Go to `Build > Build Bundle(s) / APK(s) > Build APK(s)`.
   - Your APK will be located in `android/app/build/outputs/apk/debug/`.

## 💻 Local Development

1. **Install**: `npm install`
2. **Start Dev Server**: `npm run dev`
3. **Tests**: `npm test`.

## 💾 Backup & Data Safety

Since v1.2.0 data is stored in SQLite (SQLCipher-encrypted file on Android; jeep-sqlite on web), with the legacy browser IndexedDB store kept as the migration source and fallback for this release - see the storage-standard note in the README.
- **Warning**: Clearing site data or "factory resetting" your browser will delete the vault.
- **Recommendation**: Use the **Export** feature in the Settings sidebar to save a copy to an external drive - note that Export writes **plaintext** JSON/CSV/TXT, so treat exported files as sensitive. For an encrypted backup, use the password-protected .vtbackup backup instead.
