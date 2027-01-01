# Spike: filecoin-pin in a browser page

Measures what issue #216 asks for, before the Filecoin driver (#151) is written. It is not a driver and
not part of the published package. The results are in
[`docs/STORAGE-BACKENDS.md`](../../docs/STORAGE-BACKENDS.md#measured-in-a-browser-page).

```bash
npm install        # in the repository root, then again in this folder
npm run car        # two backups of a synthetic database, made by this package
npm run bundle     # bundle size after tree shaking
npm run offline    # WebAssembly under a CSP, telemetry, wallets, session keys
npm run account    # makes a throwaway calibration key once, shows its address and balances
npm run upload     # uploads and fetches back; needs test FIL and test USDFC on that address
node measure-upload.mjs worker   # a whole upload in a worker, under pad's policy unchanged
node measure-providers.mjs       # every block by its own CID, from each provider
npm run kubo       # fetches the uploads with three throwaway Kubo nodes; needs `ipfs` on the PATH
```

`npm run offline` needs the browsers of the `playwright-core` version pinned here. It reads the calibration
chain, sends no transaction and answers the telemetry host itself, so nothing reaches it.

`node account.mjs import <address>` takes an existing test account instead: it asks for the key without showing
it and accepts only the one that belongs to that address.

`npm run upload` sends transactions on calibration only. The key lies in `.env.calibration`, which git
ignores, and is never printed; the page sees only a wallet that signs, never the key. Never put a key there
that holds real money. Whatever is uploaded is public. Results go to `out/`, which is not committed.
