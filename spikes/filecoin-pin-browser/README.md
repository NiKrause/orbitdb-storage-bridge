# Spike: filecoin-pin in a browser page

Measures what issue #216 asks for, before the Filecoin driver (#151) is written. It is not a driver and
not part of the published package. The results are in
[`docs/STORAGE-BACKENDS.md`](../../docs/STORAGE-BACKENDS.md#measured-in-a-browser-page).

```bash
npm install        # in the repository root, then again in this folder
npm run car        # two backups of a synthetic database, made by this package
npm run bundle     # bundle size after tree shaking
npm run offline    # WebAssembly under a CSP, telemetry, wallets, session keys
```

`npm run offline` needs the browsers of the `playwright-core` version pinned here. It reads the calibration
chain, sends no transaction and answers the telemetry host itself, so nothing reaches it. Everything goes to
`out/`, which is not committed.
