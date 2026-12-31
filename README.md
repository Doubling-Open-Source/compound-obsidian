# Compound

Your Compound workspaces as folders and notes in an Obsidian vault, with live pages, other people's carets and sharing.

## What it does

- **Live notes.** A note you open is live: other people's changes show as they type, with their carets.
- **Compound's list of pages.** In the left sidebar, laid out as on Compound's website: the workspace menu, Teamspaces, Shared with me and Private, with one row for each page. You can add, rename, move and delete pages there. Compound asks first when a move changes who can open a page. The list opens by itself the first time, and "Compound: Show pages" opens it again. Obsidian's own list stays as it is, under Files.
- **Sharing and links.** The file menu and the editor menu have Share…, Copy Compound link, Open in browser and Compound version history. The command palette has the same, with "Compound: Show pages" and "Compound: Show panel". None has a shortcut. You can set one in Obsidian's settings, under Hotkeys.
- **The panel.** It shows "Questions for you", the notes open live, and "Things to know".
- **The status bar.** It shows Synced, Offline, Can't reach Compound, Signed out or Stopped. Clicking it opens the panel.

## What you need

- **A Compound account.** The plugin works only with one. You can create one at [compound.doubling.io](https://compound.doubling.io).
- **On a Mac:** the Compound Mac app, installed and signed in. It keeps the vault in step with Compound.
- **On an iPhone, iPad or Android phone:**
  - Obsidian 1.11.4 or later.
  - A new vault, stored on the phone. The only note it may hold is the welcome note Obsidian puts in a new vault. The plugin doesn't use a vault that holds other notes, is in iCloud, has Obsidian Sync turned on, or was set up by the Compound Mac app.

## What it connects to

- **On a Mac:** only the Compound Mac app on the same Mac. The plugin makes no network calls.
- **On a phone:** only these, at addresses fixed in the plugin:
  - Compound's website, to sign in.
  - Compound's servers, to sync your pages and their files.
  - Google Firebase: Firebase Authentication to sign in, Cloud Firestore for live text and for signals that a workspace changed, and the Firebase Realtime Database for who else is on a page.

## Files outside the vault

On a Mac, the plugin connects to the Compound Mac app through a socket, in a folder the Mac app makes outside the vault. The plugin uses it only if the folder is yours and private to you. It opens no other file outside the vault.

## Node, on a Mac only

The plugin runs on phones as well as Macs, so it isn't marked desktop-only. It loads Node's modules only in Obsidian on a Mac, after checking that Obsidian runs on a desktop. It uses them for the socket to the Compound Mac app, for reading notes' files in the vault, for SHA-256 and for timers. On a phone, and on Windows and Linux, it loads none of them.

## Changes to the vault on a phone

Compound sets the vault up when the plugin first starts, and checks it again at every start:

- It adds a hidden `.compound` folder, which marks the vault as Compound's.
- It sets these Obsidian settings:
  - links in Markdown format, with paths relative to the note
  - links updated when a file is renamed
  - new notes and attachments in the current folder
  - deleted files moved to the vault's `.trash` folder

## Your data

Your pages and files are kept on Compound's servers, on Google Cloud in the United States. [Compound's privacy policy](https://compound.doubling.io/privacy) says what Compound collects, what it's used for and how long it's kept.

## Source code

This repository holds the plugin's whole source. Each release's code is copied here from Compound's main repository, as one commit named after the version.

- `src/`: the plugin.
- `packages/client-contract`, `packages/sync-core`, `packages/text`: the shared code the plugin bundles.
- `manifest.json`, `styles.css`: two of the plugin's three files, as each release has them.
- `production.json`: where a phone finds Compound. These are the website's public settings, the same ones it gives every browser, and nothing secret.
- `versions.json`: the oldest Obsidian each version of the plugin works with.
- `scripts/build.mjs`, `eslint.config.mjs`, `tsconfig.json`: the build, Obsidian's lint rules and the type check.
- `scripts/without-script-loaders.mjs`: keeps out of `main.js` the two parts of Firebase that add a script element to a page, which the plugin never uses: its sign-in code comes from Firebase's build for browser extensions, and its live database comes without the fallback for when WebSockets fail. It is copied from Compound's main repository with each release, like `src/`.

The bundled libraries are pinned to the versions Compound tested, in `package.json`'s `dependencies` and `overrides`.

### Build

```
npm ci
npm run build
```

This makes `main.js`, beside `manifest.json` and `styles.css`: the plugin's three files, which each release has attached. The same source gives the same `main.js` on any computer and in any folder, so Obsidian's plugin directory can build it again and check that it matches the release.

### Check

- `npm run check`: the type check.
- `npm run lint`: Obsidian's own lint rules, set up the way the plugin directory runs them on each release. Errors stop a listing, and warnings don't.

### What the Mac part uses Node for

- `net`: the socket to the Compound Mac app, in a folder outside the vault.
- `fs`: checking that folder is private to the person, and reading a note's file in the vault to compare it with the editor.
- `crypto`: a faster SHA-256. Elsewhere, lib0's SHA-256 gives the same answers.
- `timers`: Node's timers, which keep time while Obsidian's window is hidden, so the Mac app knows the plugin is still running. The window's timers slow down then.

`src/main.ts` loads `src/desktop.ts` only in Obsidian on a Mac, and `src/desktop.ts` checks that Obsidian runs on a desktop again before it loads any of them with `import()`.

## Licence

Copyright (C) 2026 Doubling, Inc. The plugin is free software under the GNU General Public License, version 3, in [LICENSE](LICENSE). [NOTICE](NOTICE) holds the copyright and licence notice that the build puts at the end of `main.js`. The name Compound and the Doubling and Compound logos aren't covered by the licence.

The plugin also holds these open-source libraries, each under its own licence, given in full in NOTICE:

- Firebase: Apache License 2.0
- idb: ISC
- lib0: MIT
- re2js: MIT
- tslib: 0BSD
- Yjs: MIT
