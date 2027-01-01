# Storage backends after Storacha

Storacha switched off writes on 2026-05-15 and the service is now gone (the evidence is in the
[STORACHA-SUNSET.md](STORACHA-SUNSET.md)). This document evaluates what
can take the backend slot. Everything below was checked on **2026-09-05**; prices and API shapes move,
so re-check before committing to one.

## 1. What the backend slot has to do

The storage half of this library is small, and the contract in `lib/backends/types.js` is the whole
of it: `putBlob` and `getBlob`; `pinCid` where a service can fetch from IPFS itself; `list` and
`remove` where it offers them; and a `capabilities` object, so the bridge picks a strategy instead
of guessing. Around that sits the OrbitDB work — block extraction, `zdpu*`↔`bafkre*` CID bridging,
CAR packing, identity and access-controller preservation, courier-sync — none of which cares who
stores the bytes. What a backend has to give:

1. **Byte-exact round trip.** The whole point of the library is that a restored database has the same
   block CIDs and the same identity. A backend that re-chunks content and hands back _its_ CID breaks
   that; a backend that stores an opaque blob (our CAR) and returns it unchanged does not.
2. **Node.js and browser.** The pages in `examples/svelte/` run in the browser.
3. **A way to find a backup again.** Restore finds one by CID, by the IPNS pointer `pointer-ipns`
   derives from a secret, or by asking the service: `listAlephStores` on Aleph, `list()` where a
   driver offers it.
4. **Retrieval without the writer.** Disaster recovery means the machine that wrote the backup is gone.
5. **Delegated auth**, so a key in a browser signs and an account pays — Aleph's `security`
   aggregate (`createAlephAuthorizer`), Pinata's presigned URLs and scoped keys.

Note (1) and the CAR path in `lib/backup-car.js` / [CAR-BACKUP.md](CAR-BACKUP.md) together: **the
CAR is the unit of every backup**, because a CAR is an opaque blob to the backend and a full block
store to us. The per-block upload path is the one that constrains backend choice.

## 2. Filecoin Onchain Cloud — Synapse SDK

[`@filoz/synapse-sdk`](https://www.npmjs.com/package/@filoz/synapse-sdk) v2.0.0, released 2026-09-03;
89 releases; docs at [docs.filecoin.cloud](https://docs.filecoin.cloud/). This is where Storacha itself
pointed: `@storacha/filecoin-pin-migration` ("Migration library from Storacha to Filecoin on Chain")
is built on `@filoz/synapse-core`.

The stack: **FWSS** (Filecoin Warm Storage Service) rents warm storage, **PDP** makes providers prove
daily that they still hold the data, **Filecoin Pay** streams payment per proven epoch, **FilBeam** is
the optional CDN.

```js
const synapse = Synapse.create({
  account,
  source: "@le-space/orbitdb-storage-bridge",
  chain: mainnet,
});
await synapse.storage.prepare({ pieceSizes: [BigInt(car.byteLength)] }); // deposit + approval, 1 tx
const { pieceCid, copies } = await synapse.storage.upload(car); // 2 providers by default
const bytes = await synapse.storage.download({ pieceCid });
```

| Our need  | Synapse                                                                     |
| --------- | --------------------------------------------------------------------------- |
| Write     | `synapse.storage.upload(bytes)` → `pieceCid`                                |
| Discovery | `synapse.storage.findDataSets()`, then pieces per data set                  |
| Delete    | `terminateService({ dataSetId })` — ends the rail, provider may then delete |
| Auth      | EIP-712 signatures from a wallet; **session keys** for delegation           |

**Costs.** $2.50/TiB/month/copy with a 2-copy minimum, $0.12/data set/month for proving, a refundable
~$0.50 lifecycle reserve per data set, up to $14/TiB egress if FilBeam is enabled, plus a one-time
per-operation fee to the provider for each on-chain action. Payment is in USDFC; gas is in FIL. FWSS
keeps a fixed **30-day prepaid lockup** — fall below it and the provider may start removing data.

**Limitations**

- **Below 127 bytes an upload is stored but not indexed.** Synapse SDK 3.3.2 accepts it (measured in §3), but
  it cannot be found by its CID. Individual OrbitDB blocks fall under that, and one on-chain piece per block
  would be absurd anyway. CAR-only, in practice.
- **On-chain write path.** Every backup is a transaction: a wallet, FIL for gas, and a confirmation
  wait. "Incremental backup after each database mutation" (README use case 3) becomes a per-mutation
  gas cost. Batching, or a pointer record like the one `pointer-ipns` publishes, stops being an
  optimisation and becomes a requirement.
- **Fixed cost floor.** ~$1.44/year per data set before a single byte is stored. Irrelevant at 1 TB,
  dominant for a 5 MB database.
- **Rental, not permanence.** Stop funding the rail and the data goes. That is honest, but it means a
  backup needs a funded wallet behind it for as long as you want the backup.
- **Not IPFS-addressed.** You get back the CAR by `pieceCid`, not the blocks by their CIDs — fine for
  our restore path (we import the CAR into Helia), but the "restore straight from any IPFS gateway"
  property is lost unless you also use Filecoin Pin (below).
- **Browser UX.** `window.ethereum` and a wallet popup per operation, unless session keys are used.

**Worth having**

- **PDP turns "is my backup still there?" into an on-chain question.** Storacha never offered that, and
  for a disaster-recovery library it is the single most valuable property on this page.
- **Session keys** are a real analogue of the delegation this library wants: ephemeral keys registered in a
  `SessionKeyRegistry` contract, scoped to specific permissions (EIP-712 type hashes, custom hashes
  allowed), with an expiry (SDK default 1 hour). Capability + expiry + delegation, on-chain instead of
  in a UCAN chain.
- Two independent providers by default; provider choice and termination are yours, not a company's.

## 3. Filecoin Pin — the same stack, IPFS-shaped

[`filecoin-project/filecoin-pin`](https://github.com/filecoin-project/filecoin-pin) sits on top of FOC
and keeps the IPFS semantics: it packs content into a CAR, uploads it to a storage provider, and the
provider **announces it to IPNI so it resolves through standard IPFS gateways** — Kubo, Helia, HTTP
gateways. Live on mainnet. The docs name Storacha refugees as the target audience.

This is the closest thing to a drop-in for what Storacha did: content stays CID-addressed, retrieval
stays gateway-shaped, and the p2p-first restore path in this library keeps working unchanged. It
inherits the FOC economics and the wallet requirement from §2. Its IPFS Pinning Service API daemon is
explicitly **beta, not for production** (no quotas, no rate limits, in-memory state), so treat the
library/CLI as the integration surface, not the pinning API.

### Measured in a browser page

Issue #216, with `filecoin-pin` 3.1.0, `@filoz/synapse-sdk` 3.3.2, `@filoz/synapse-core` 0.13.5,
`@hugomrdias/commp-wasm` 0.1.5 and `viem` 2.58.15, built with Vite 8.4.6. What needs no upload was measured
on 2026-12-28 in Chromium 149, Firefox 151 and WebKit 26.5, as Playwright 1.61.1 ships them; all three gave
the same answers. The uploads ran on 2027-01-01 from Chromium 149 on the calibration testnet, with synthetic
data. That machine was busy and behind a VPN, so read the times as upper bounds. The page and its scripts are
in [`spikes/filecoin-pin-browser`](../spikes/filecoin-pin-browser/README.md).

| Question | State | Result |
| --- | --- | --- |
| Bundle of a page that uploads one CAR | measured | 214 kB gzip (799 kB raw) through `filecoin-pin/core/*`; 271 kB (995 kB) through the package's main entry |
| The same with `createCarFromFile`, for a sealed blob | measured | 267 kB gzip (985 kB raw) |
| For comparison | measured | raw Synapse SDK 194 kB gzip, `viem` alone 89 kB |
| Does PieceCID hashing need WebAssembly | measured | Yes. Under Le-Space/pad's CSP it fails on the page; with `'wasm-unsafe-eval'` added it works |
| Telemetry | measured | With `configureTelemetry({ disabled: true })` a whole upload sent nothing to a telemetry host; left on, one `POST` to `betterstackdata.com` (answered locally, not sent out) |
| Upload of a CAR this package built, two copies | measured | 2.5 MB, both copies confirmed on chain: 123 s for the sealed backup, which created two data sets, 84 s for the plain one, which reused them |
| Time until `cid.contact` lists the root | measured | 81 s and 41 s after the first provider had the bytes. That is 6 s after the on-chain confirmation, and 17 s before it |
| Are inner blocks listed | measured | Yes, all 3 of the sealed backup and the 5 asked of the plain one |
| Retrieval by PieceCID | measured | Byte-exact from both providers, for all three uploads |
| Retrieval by CID from the provider's `/ipfs` | measured | All 43 blocks of the plain CAR, by their own CIDs, from both providers. About 20 in quick succession are answered, then `429` |
| Retrieval by root CID with a stock Kubo 0.42.0 | measured | The sealed backup came back byte-exact in 87 s. The plain CAR's root and an inner block came in 66 s, as single blocks. An earlier try, on a busier machine with failing name lookups, timed out after 150 s |
| The same with DHT-only routing, and with HTTPS retrieval turned off | measured | Nothing within 150 s, while a control file from the public network arrived in 14 s. The providers are found through the index and answer over HTTPS only |
| Session key | measured | The owner signs one transaction, `login`, for four permissions; it lasts 3600 s by default. After that the page uploaded without asking the wallet once. With an expired key the contract refuses (`InvalidSignature`), but only after the provider has received the bytes |
| The same without a session key | measured | The owner signs three times per upload (typed data, no transaction) |
| Upload below 127 bytes | measured | A CAR of 104 bytes is stored, confirmed on chain and byte-exact by PieceCID, but neither provider indexed it, in two tries: no `/ipfs`, no `cid.contact`. A CAR of 136 bytes was indexed like the large ones |
| Wallet under `frame-src 'none'` | measured | An injected `window.ethereum` signs; an iframe is blocked, and loads once the directive allows it |

What follows from it:

- **The `.wasm` is not a file.** It is base64 inside the JavaScript, so looking for `.wasm` files finds
  nothing. The import succeeds under a strict CSP, and the error comes with the first hash.
- **A worker avoids the CSP change, for some hosts.** pad sets its policy in a `<meta>` tag, which a worker
  loaded from the same origin does not inherit. A whole upload, hashing included, ran in such a worker with
  pad's policy unchanged, both copies byte-exact (Chromium; the hash alone in all three browsers). Where the
  policy is a response header on every file, the worker fails like the page.
- **One harmless CSP report remains.** `zod`, which Synapse brings along, probes `new Function("")` once and
  catches the refusal. A page that collects CSP violations will see it.
- **`initializeSynapse()` does not take an injected wallet as it is.** Given the address, it sends
  `eth_signTypedData_v4` to the RPC endpoint, which refuses it. Either use
  `Synapse.create({ transport: custom(window.ethereum) })`, or wrap the wallet with viem's `toAccount()` so
  that `signTypedData` goes to it. The plain upload above ran the second way.
- **A plain CAR and a sealed one need different handling.** `createCarFromFile` wraps a sealed backup as a
  UnixFS file and refuses a CAR. The root of this package's plain CAR is the OrbitDB manifest, which names
  the log entries nowhere: asked for that root as a CAR, a provider returns one block of 43. The sealed
  backup comes back whole that way, in 4 blocks. Its CAR has the same size but not the same bytes, so only
  the PieceCID gives back what was uploaded.
- **Restore in one request, not block by block.** The rate limit makes a restore that walks the log slow,
  and the `429` carries no CORS header, so a page sees a network error instead of the status.
- **An upload that returns is not always findable.** `executeUpload` reports `complete: true` together with
  `ipniValidated: false`. The 104-byte upload did. A driver
  has to look at both, and `minBlobSize: 127` stays right for restore by root CID.
- **Calibration has two approved providers**, 2 and 9, both in Cheltenham and both under `ezpdpz.net`. Two
  copies there are two data sets with one operator.
- **Price of a first backup**, read from the chain for 2.5 MB: a deposit of 0.62 USDFC per copy, of which
  0.50 is the refundable reserve and 0.12 the 30-day lockup. One-time fees of 0.036 USDFC are listed
  apart from it. The owner also funds Filecoin Pay. This account had approved the
  storage service before; a new one does that once as well.

## 4. Lighthouse

[`@lighthouse-web3/sdk`](https://www.npmjs.com/package/@lighthouse-web3/sdk) v0.4.7, released
2026-07-10. A pay-once-store-forever model: a one-time payment funds an endowment pool that renews
Filecoin deals in perpetuity. Roughly **$2–5/GB, once**.

**Fits us surprisingly well**

- **CAR upload exists**: `uploadCAR()` posts to `/api/v0/dag/import`, a Kubo-shaped DAG import, so the
  blocks inside keep their CIDs. Content stays IPFS-addressed and gateway-retrievable.
- `getUploads()` replaces `upload.list()`; `deleteFile()` replaces `upload.remove()` — the driver's
  `list()` and `remove()`.
- **IPNS is built in** (`ipns --generate-key`, `--publish`) — the pointer `pointer-ipns` publishes
  through the key it derives would come from the service instead of being built.
- Access control by wallet address (`share-file`, `revoke-access`) on top of Kavach threshold
  encryption, plus token-gated conditions. Not UCAN, but a working delegation story for _reads_.
- PODSI proofs, `dealStatus`, an alternative Walrus/Sui backend, an S3-compatible API.

**Limitations**

- **API-key bearer auth.** No delegation of write capability, no DID-based identity, nothing that maps
  onto a scoped, revocable grant. The browser is not excluded, though: `getApiKey(publicKey, signedMessage)`
  posts to `/api/auth/create_api_key`, so each user mints **their own** key by signing with their own
  wallet — no shared secret has to be shipped. What is lost is scope and expiry: the key is an
  unscoped, long-lived bearer credential for the whole account (upload, delete, list, IPNS), so an XSS
  is a full account takeover, and there is no way to hand someone "may add to this space until Friday".
- **The perpetuity promise is custodial.** It is a company-run endowment pool, not a protocol
  guarantee. Storacha is the reason to weigh that: the pay-once model concentrates all the risk at the
  moment of payment, and there is no rail to stop funding if the operator stops delivering.
- **Cost model mismatched with rolling backups.** Every timestamped backup is paid for _forever_, even
  the ones you would happily expire after a week. Deleting does not refund.
- **Node CAR upload needs a `.car` file on disk** (the SDK reads a path via `fs-extra` and rejects any
  other extension); the browser path takes a `File`. We build CAR bytes in memory, so Node needs a
  temp file.
- `gateway.lighthouse.storage` answered **402 Payment Required** for a CID not stored with them, so
  treat their gateway as serving their own customers' content, not as a general IPFS gateway.

**Measured 2026-09-17**, with the driver in `lib/backends/lighthouse.js` and the "Live backends"
workflow, on an account whose trial had run out:

|                                                  | Result                                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| The API key, listing (`api/user/files_uploaded`) | accepted, `200`                                                                      |
| Any upload (`api/v0/add`)                        | `403` "Trial expired — Your trial period has expired. Please upgrade to a paid plan" |
| The gateway, for a CID it does not hold          | answers promptly; reported as not found                                              |

So uploads, the CAR round trip and a database restore are **not yet verified against a live
account** — that waits for a paid plan and is tracked in
[issue 60](https://github.com/NiKrause/orbitdb-storage-bridge/issues/60). What the offline tests pin
down instead are the request and answer shapes of `@lighthouse-web3/sdk` 0.4.7. The driver reports
an expired plan as `UNSUPPORTED`, not as a bad key.

## 5. Pinata

The only candidate with a **pin-by-CID** endpoint, which for this library is the interesting one:
`pinata.upload.public.cid(cid)` returns `{ id, cid, status: "prechecking" | "retrieving" }` — the
service goes and fetches the content from the IPFS network. We already run Helia, so no bytes move
through a vendor API and hash preservation stops being something a service could get wrong. The
driver deletes through `remove()`, by file id, with the JWT.

**The delegation story is the best on this page.** Not UCAN, but real:

- **Presigned upload URLs** — `createSignedURL({ expires, maxFileSize, mimeTypes })`, minted server
  side and handed to a browser. Time-bounded, size-bounded, single-use. That is a capability.
- **Scoped keys over the API** — `keys.create` / `keys.revoke` with scopes such as `org:files:write`,
  so a per-user key can be minted and torn down instead of shared.
- **MPP server** — account-free uploads with no API key at all: `POST /v1/pin/public?fileSize={bytes}`
  answers `402 Payment Required`, you pay USDC on Tempo, and it returns a signed upload URL. For a
  browser with a wallet and no account, this is the shortest path on this page.

  **Measured 2026-09-09**, since the price was previously taken from the published formula. The 402
  carries a `www-authenticate: Payment …` header whose `request` is base64 JSON — amount, currency
  contract, `chainId 4217`, recipient:

  | file size | `amount` | at 6 decimals | `GB × $0.10 × 12` |
  | --------- | -------- | ------------- | ----------------- |
  | 1 KB      | 1000     | $0.0010       | $0.0000           |
  | 100 KB    | 1000     | $0.0010       | $0.0001           |
  | 1 MB      | 1200     | $0.0012       | $0.0012           |
  | 100 MB    | 117200   | $0.1172       | $0.1172           |
  | 1 GB      | 1200000  | $1.2000       | $1.2000           |

  The formula holds exactly from 1 MB up, and a gigabyte is $1.20 as stated. **The floor is $0.001,
  not $0.01** — an earlier reading of this page was out by a factor of ten, and with it the
  conclusion that "$0.01 covers anything up to ~80 MB": 80 MB quotes about $0.094. The floor bites
  below roughly 1 MB, which is the size range an OrbitDB backup actually lives in, so the difference
  matters here more than at the top of the table.

  Two things the probe does not settle: the currency contract's decimals are inferred from the
  formula matching at 1e6 rather than read from the chain, and each quote carries a `challengeId`
  with a short `expires`, so a driver has to pay against the quote it was given rather than cache
  a price.

**Limits.** 60 requests/minute on the free tier (250 Picnic, 500 Fiesta), 30/minute on `data/`
endpoints; 25 GB per upload, resumable required above 100 MB; 10 MB for `pinJSONToIPFS`.

**Limitations**

- **"Binary files are only allowed on a case by case basis, please contact team@pinata.cloud."**
  A CAR is `application/octet-stream`. This one line could invalidate the whole class-2 path here and
  has to be tested before Pinata is trusted with CAR backups — the pin-by-CID path sidesteps it.

  **Measured 2026-09-17 on the free plan**, with the driver in `lib/backends/pinata.js` and the
  "Live backends" workflow:

  |                                                                               | Result                                                                                                                                      |
  | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
  | Upload, listing, deletion (v3 API)                                            | work                                                                                                                                        |
  | A CAR uploaded as a plain file                                                | accepted, and comes back byte for byte — the line above did not bite                                                                        |
  | Pin by CID                                                                    | `403` "This feature is not supported by the current plan type" — paid plans only                                                            |
  | Reads through the shared `gateway.pinata.cloud`                               | `429` during the restore suite, after the conformance suite's reads                                                                         |
  | Reads through the account's dedicated gateway                                 | a fresh upload is served within 2–3 s; all 51 conformance and restore tests pass                                                            |
  | A dedicated gateway from a _different_ account than the key                   | `403` "The owner of this gateway does not have this content pinned to their Pinata account" (ERR_ID:00006) for every read, still after 96 s |
  | A file name with a path (`<space>/backup-…`, as `backupDatabase` names files) | stored as a folder: the upload answers with the folder's CID, and a gateway serves its HTML listing                                         |

  So the driver makes pin by CID opt-in (`pinByCid: true`) like CAR import, waits out gateway 429s,
  uploads only the last segment of a file name (the full name stays the upload's `name`), accepts a
  gateway as the bare domain the dashboard shows, and wants the dedicated gateway **of the key's own
  account** as `gateway` for anything beyond a test. The live workflow checks that pairing before
  its suites run.

- A company with an account, a plan and a rate limit. No proofs, no on-chain anything, no way to
  verify a backup exists other than asking them.
- HTML retrieval needs a dedicated gateway with a custom domain.

## 6. Aleph Cloud

Probed directly on 2026-09-05, because your own `relay-button` and `shared-aleph-tooling` already
post to these endpoints:

| Endpoint on `ipfs.aleph.cloud` / `ipfs-2.aleph.im`              | Result                                                                                                                                                                |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v0/add`                                              | `400` on an empty body — exists, **no API key**, response carries `access-control-allow-origin: *`, `access-control-allow-credentials: true`, `server: Aleph.im IPFS` |
| `POST /api/v0/dag/import`                                       | `404`                                                                                                                                                                 |
| `POST /api/v0/block/put`, `/dag/put`, `/pin/add`, `/cat`, `/id` | `404`                                                                                                                                                                 |

**Measured again on 2026-10-27: every `/api/v0/` call on those hosts answers 404 now** – they serve
the gateway only. Uploads go to an API node instead, `POST api2.aleph.im/api/v0/ipfs/add_file`:
no key up to 25 MiB (kept a day, until a STORE names it), and up to 1 GiB with a signed STORE
message in a `metadata` part beside the file, which the node keeps in the same call after checking
the signature, the balance and that the CID it made is the one the message names. Its CORS
preflight answers any origin, so a browser can count the upload. The driver computes the CID
first, as `ipfs add` does by default; a 16-byte and a 600 KB file gave the node's CID.

So: **yes, a browser can post to Aleph directly, with no API key and no proxy.** That answers
the question this section exists for. Two qualifications, both from the first probe:

- **Only `add` exists.** No CAR import, no `block/put`, so dag-cbor OrbitDB blocks cannot be written
  with their own CIDs. The CAR goes up as one opaque file and the inner CIDs come back when we import
  it into Helia ourselves — the same trick as FOC, for the same reason.
- **`add` is ingest, not persistence.** Retention comes from a wallet-signed STORE message with the
  `ipfs` storage engine — `aleph.storage.pinIpfs()` in the JS SDK, `aleph file pin <CID>` on the CLI,
  posted to `api2.aleph.im/api/v0/messages`. So Aleph is class-2 for the bytes and class-1 for the
  pin, and the browser needs a wallet but never a bearer token. Retrieval is
  `https://ipfs.aleph.cloud/ipfs/<cid>`.

### Cost, and who pays

Measured on 2026-10-03 against `api2.aleph.im`, with throwaway accounts and 2 MiB of random bytes
([#147](https://github.com/NiKrause/orbitdb-storage-bridge/issues/147)).

- **Credits, by the day.** A STORE whose content carries `payment: { type: "credit" }` is paid
  from the account's credits.
  - About 54 credits per MiB and day. 1 USD buys about 1,000,000 credits, so 100 MiB kept for a
    year costs about 2 million credits.
  - Aleph wants credit for at least one day (`min_runtime_days: 1`). Otherwise it rejects the
    STORE with `error_code: 6`, and the details name how much the account had and how much is
    needed.
  - `aleph-pin` sends this field by default since #147.
- **Without `payment`, the STORE is `hold`.** That is the 2022 model: 3 MiB per ALEPH token, locked
  on the account, and deprecated. Such a STORE was processed at once for an account holding nothing,
  which says nothing about whether the file is covered.
- **The owner pays, not the delegate.** One funded account can let other keys send STORE messages
  for it: its `security` aggregate, set with `createAlephAuthorizer`. A delegate with no credit at
  all stored for a funded owner. The owner's credit was checked, and the cost appeared on the
  owner, not on the delegate. So the key in a browser signs, and the account pays.
- **One chain of several: `ref`.** A STORE may carry Aleph's free-text `ref`, and the messages API
  filters by it (`refs=`, together with `owners=`). `createAlephPin({ ref })` stamps it on every STORE,
  `listAlephStores({ ref })` and `forgetAlephStores({ ref })` ask for that chain alone — the
  increments of one database on an account that keeps several, without downloading the others to
  find out which is which. Opaque to Aleph; use a derived fingerprint rather than an address.
- **Listing by the owner.** `messages.json?owners=<account>` finds every STORE kept for an account,
  a delegate's included; `addresses=` matches the sender and misses those. `listAlephStores` wraps
  this, so a page can find a backup by the paying account's public address alone.

### Forgetting

A STORE is paid for by the day until a FORGET releases it. The FORGET is a message, not a call on the
file: it names the STOREs' item hashes, is signed by the paying account or by a delegate whose grant
includes `FORGET`, and is irreversible — the file has to be stored again. That is why the Aleph
driver says `deletion: false`: `remove()` by handle is not what Aleph offers, and the driver holds
no key that could sign one. `createAlephForget` and `forgetAlephStores` in `backends/aleph-pin` are
where it lives; Pinata and Lighthouse delete through their drivers' `remove()`.

```mermaid
sequenceDiagram
    autonumber
    participant App as Application
    participant F as aleph-pin<br/>forgetAlephStores
    participant List as listAlephStores
    participant Forget as createAlephForget → forget(hashes, reason)
    participant Key as signer<br/>sign(address, payload)
    participant API as api2.aleph.im
    participant Wait as waitForMessage

    App->>Forget: createAlephForget({ sender, owner?, sign, channel })
    App->>F: forgetAlephStores({ owner, channel, ref?, forget, keep?, reason?, batch: 50, settle? })
    loop pages of 100, until the API's total is reached
        F->>List: listAlephStores({ owner, channel, ref?, pagination: 100, page })
        List->>API: GET /api/v0/messages.json?owners=&msgTypes=STORE&channels=&refs=
        API-->>List: { messages[], pagination_total }
        List-->>F: stores[{ cid, itemHash, time }]
    end
    F->>F: kept = stores.filter(keep), targets = the rest, as item hashes
    loop batches of `batch` item hashes
        F->>Forget: forget(hashes, reason)
        Forget->>Forget: buildForgetMessage → content { address: owner ?? sender, time, hashes, reason? }
        Forget->>Key: sign(sender, "ETH\n<sender>\nFORGET\n<item_hash>")
        Key-->>Forget: signature
        Forget->>API: POST /api/v0/messages { message, sync: true }
        API-->>Forget: 200/202 { message_status }
        Forget-->>F: { itemHash, status }
        opt status === "pending"
            F->>Wait: waitForMessage(itemHash, settle)
            Wait->>API: GET /api/v0/messages/{itemHash}, every 2 s, until processed | rejected | timeout
            API-->>Wait: { status, error_code?, details? }
            Wait-->>F: final
        end
        alt processed
            F->>F: forgotten += hashes
        else rejected
            F->>F: rejected += { itemHash, errorCode }
        else still pending when time ran out
            F->>F: pending += { itemHash, forget, status }
        end
        F-->>App: onProgress({ done, total })
    end
    F-->>App: { forgotten[], kept[], rejected[], pending[], failed[] }
    Note over API: the forgotten STOREs' files are unpinned and stop costing credits — a FORGET from another account is rejected
```

`forgotten` holds only what Aleph confirmed; `pending` what it had not decided in time, for the
caller to follow by item hash; `failed` a batch that could not be sent. Never forget without a
`keep` that spares the newest full backup: [LIVE-BACKUP.md](LIVE-BACKUP.md) "Deleting an archive"
and [APP-BACKUP.md](APP-BACKUP.md) "Replacing an old backup" show the two callers.

## 7. Your own relay

The most interesting backend here is not a vendor. [`relay-button`](https://github.com/NiKrause/relay-button)
already deploys an internet-reachable libp2p and OrbitDB relay on Aleph from a button inside the app,
paid from the user's own credits and stopped when the collaboration ends — and of the relays in that
family, `orbitdb-relay` is the one that stores something rather than only brokering connections.

A relay the user owns holds no third-party bearer token, can mint Pinata presigned URLs for its own
browsers, and is already the peer the p2p-first restore path talks to. It reframes "server relay vs
browser app" from a limitation into the missing tier: the browser keeps the data, the relay keeps it
reachable, and a paid backend is the third copy rather than the only one.

## 8. Cost sketch

A 5 MB database, one timestamped backup a day, one year kept. Assumptions visible so you can redo them.

|             | Filecoin Onchain Cloud                                                    | Lighthouse                  |
| ----------- | ------------------------------------------------------------------------- | --------------------------- |
| Year-1 data | ~1.8 GB                                                                   | ~1.8 GB                     |
| Storage     | ~$0.10/year (2 copies)                                                    | $3.60–9.00 **once**         |
| Fixed fees  | $1.44/year proving + ~$0.50 refundable reserve                            | none                        |
| Per-backup  | one on-chain fee × 365 — **unmeasured, and the number that decides this** | included                    |
| Year 2+     | same again                                                                | pay again only for new data |
| Stop paying | data goes                                                                 | data stays                  |

The crossover: below a few GB kept for many years, Lighthouse's one-time payment beats FOC's fixed
floor. Above that, or when backups expire and get deleted, FOC's rental model wins. For a single small
database backed up rarely, Lighthouse is cheaper by an order of magnitude; for a churning
backup-per-mutation workload, the FOC per-operation fee is the whole cost and has to be measured before
choosing.

## 8b. Choosing one, or several, from a page

Two pieces sit between the drivers above and an application that lets somebody pick.

**`createBackendFromChoice({ kind, ... })`** turns a name and, where a service needs one, a
credential into a driver — which is what a page has, since a reader ticks a service and pastes
their own key. Every vendor module is imported lazily, so a page that chose Aleph ships neither
the Pinata nor the Lighthouse driver. A missing key is refused there and then, with the service
named, rather than at the first upload, so a button can be disabled with a reason. `resolveBackend`
accepts the same `kind`, so there is one decision rather than two.

```js
const backend = await createBackendFromChoice({
  kind: "lighthouse",
  apiKey,
  keyOwnership: "user",
});
```

`keyOwnership: "user"` is not decoration: it is what makes `browserSafeAuth` true, and it is only
honest when the reader minted that key themselves.

**A gateway is part of the choice**, and since the public path gateways were retired on 2026-09-21
it is usually the reader's own account's — `<name>.mypinata.cloud`, `<name>.lighthouseweb3.xyz` —
because the shared ones either want that account's key or answer `402`:

```js
const backend = await createBackendFromChoice({
  kind: "pinata",
  jwt,
  gateway: "silver-fox.mypinata.cloud", // a bare domain is read as https
});
```

The two services' gateways are not interchangeable — Pinata's answers `401` for content it does
not hold, Lighthouse's answers `402` — so with several services chosen, `gateway` is an object and
a single string is refused rather than handed to all of them:

```js
const backend = await createBackendFromChoice({
  kind: ["pinata", "lighthouse"],
  jwt,
  apiKey,
  gateway: {
    pinata: "https://silver-fox.mypinata.cloud",
    lighthouse: "https://preferred-cat.lighthouseweb3.xyz",
  },
});
```

Aleph's driver tries a list rather than one host, so a single `gateway` becomes a list of one,
with `/ipfs` appended where it is missing. Pass `gateways` instead to give it the whole list; it
wins over `gateway` where both are set.

**`createMirrorBackend([...])`** writes one backup to several services and reads it back from
whichever answers first, behind the same contract, so `dehydrate` and `restoreFromCID` need to know
nothing about it.

```js
const backend = await createBackendFromChoice({
  kind: ["aleph", "lighthouse"],
  apiKey,
});
```

What it promises, and what it refuses to:

|                                                      |                                                                                                                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a partial write                                      | reported, never swallowed: by default one service is enough, and the handle names who holds it and who refused. `require: "all"` when a copy everywhere is the point           |
| a read                                               | asks in order, stops at the first answer. Not a race — a race spends every service's bandwidth on every read, and on a gateway that bills per request that is somebody's money |
| `browserSafeAuth`, `carImport`, `preservesInnerCids` | true only when **every** member is, because the weakest one decides what a page leaks                                                                                          |
| `minBlobSize`                                        | the **largest** of them: a blob has to clear the strictest door                                                                                                                |
| `pinByCid`                                           | true when **any** member can pin, and only those are asked                                                                                                                     |
| `list()`, `remove()`                                 | not offered. A listing would be a union with duplicates, and a half-succeeded deletion leaves a copy behind while reporting success. Ask the service you mean                  |

## 8c. Encrypting what leaves the browser

A backup is two opaque blobs — a CAR and a small metadata JSON — and the service holding them
neither needs nor should have their contents. Since #121 that is the default: `dehydrate` refuses
to upload unless it is given a way to encrypt, or told plainly not to.

```js
await dehydrate({
  orbitdb,
  address,
  seed,
  backend,
  encrypt, // (plaintext) => { ciphertext, iv }
  decrypt, // (ciphertext, iv) => plaintext
});

// A backup meant to be readable by anyone holding the CID says so:
await dehydrate({ orbitdb, address, seed, backend, dontEncrypt: true });
```

**This package holds no keys**, and knows nothing about passkeys: it takes two functions, exactly
as `createBackendFromChoice` takes `normaliseAddress` rather than importing viem. A browser builds
them from the security key's PRF output — `@le-space/orbitdb-identity-provider-webauthn-did` ships
`getPrfOutput`, `encryptWithAESGCM` and `decryptWithAESGCM` — and should derive a **separate** key
for this, from the same secret with a different info string, so a compromised backup key is not a
signing key.

Restoring takes `decrypt` and nothing else:

```js
await hydrate({ orbitdb, seed, decrypt });
```

Two halves rather than one, because a restore does not read through a backend — it fetches from a
gateway or from peers, so `withEncryption`'s `getBlob` never runs during one. `dehydrate` wraps
the backend, `hydrate` wraps the fetcher, and a caller wiring the pieces by hand uses
`withEncryption` and `decryptingFetch` from `./backends/encryption`.

|                                   |                                                                                                                                               |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| the envelope                      | `"OSBE"`, a version, the IV length, the IV, then the ciphertext. A CAR starts with a varint and JSON with `{`, so neither is mistaken for one |
| a plaintext backup                | still restores: the envelope is recognised, and its absence means the bytes are passed through                                                |
| no key at hand                    | `explainIfEncrypted` says so, instead of failing inside the CAR reader                                                                        |
| a wrong key                       | refused with the reason, naming the CID                                                                                                       |
| `carImport`, `preservesInnerCids` | **false** through an encrypting backend: the stored bytes are an envelope, not a CAR                                                          |
| dedup                             | gone. A fresh IV each time means two backups of an unchanged database share nothing                                                           |
| verification                      | unchanged. Blocks are checked against their CIDs **after** decryption, which is what keeps a stranger's bytes safe                            |

## 9. What was decided

1. **The CAR is the default.** It is the only path that survives a minimum piece size, and the only
   one where "the backend never sees our CIDs" makes hash preservation structural rather than a
   property we hope a service preserves. `backupDatabase` asks the backend's capabilities
   (`assertCanTakeBlocks`) before a per-block backup rather than guessing.
2. **Pin by CID wherever it exists.** Pinata's `upload.public.cid` and Aleph's STORE with the `ipfs`
   engine let us publish through Helia and ask the service to hold what is already ours. It is the
   only class of backend that cannot silently change our hashes, and the cheapest one to authorise
   from a browser. On Pinata it needs a paid plan (measured 2026-09-17).
3. **Three drivers, three failure domains.** Aleph for keyless browser ingest, credits and the
   owner-pays delegation (section 6); Pinata for reach and the best delegation primitives on this
   page; Lighthouse when a small archive should be paid for once and forgotten. FOC stays evaluated,
   not built: the one property none of the others have — an on-chain answer to "is my backup still
   there?" — has not been worth a wallet per backup yet.
4. **The peers stay primary, and the user's own relay above any vendor.**
   [`relay-button`](https://github.com/NiKrause/relay-button) and
   [`orbitdb-relay-pinner`](https://github.com/NiKrause/orbitdb-relay-pinner) are what made the 504s
   at the top of this page survivable at all. A paid backend is the third copy, not the copy.
5. **The UCAN work stays Storacha-shaped.** `lib/ucan-bridge.js` is not exported and
   `@storacha/client` is an optional peer since 0.22.0; the delegation this library has is Aleph's
   `security` aggregate — scoped to a channel and revocable, not time-bounded — and Pinata's
   capability-plus-expiry URLs.

The phased plan built on this was [issue 54](https://github.com/NiKrause/orbitdb-storage-bridge/issues/54), kept out of
this page so a stale plan cannot be mistaken for a fact.

**Still to measure**

- The FOC per-operation provider fee, at the backup frequency we actually want.
- Whether a CAR round-trips byte-identically through Lighthouse's `dag/import` — verify by CID, not
  by trusting the API.
- Session keys in the browser: can one authorise a whole backup session without a popup per piece?
