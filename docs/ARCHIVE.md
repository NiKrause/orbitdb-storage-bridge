# An archive controller without a UI

`createArchive()` holds the steps a backup panel needs, once, for any application: unlock, build
the store's driver, back up (on a button press or as things change), list what the store keeps,
restore it on a device that has nothing, read the credits, delete. It draws nothing. A widget, a
settings page or a test drives it and listens to its events.

It was lifted out of Le-Space/simple-todo's `archived01`
(`apps/archived01/src/lib/archive/archive.js`, #212). That chapter's database store, key
derivation, translations and way of remembering the choice stay in the app; here they are
parameters.

```js
import { createArchive } from "@le-space/orbitdb-storage-bridge/archive";

const archive = createArchive({
  app: { id: "pad", channel: "LE-SPACE-PAD" },
  databases: () => [project],              // asked on every run
  orbitdb,
  open: (address) => openMine(address),    // the host opens with its own options
  unlock: async () => ({ seal, unseal, refFor, signer }),
  providers: ["aleph", "pinata"],          // the first is the default
  storage: { get, set, remove },           // the host's; everything sealed
  mode: "manual",                          // or "live"
});

await archive.unlock();
await archive.backupNow();
const items = await archive.list();
await archive.restore(items[0]);
```

## What the host hands in

- **`app`**: `id` names the blobs and the storage entries. `channel` is Aleph's: every STORE
  names it, and the listing finds the archive by it.
- **`databases`**: the open OrbitDB databases to archive, as a list or by name (the name becomes
  the increment's `collection`). As a function it is asked on every run, so the set follows what
  the host has open. A database that is gone from the set is let go.
- **`orbitdb`**: the node they are open in. A restore puts the blocks there. A write list kept in a
  database of its own (`OrbitDBAccessController`) is found there, so it goes along with the
  database it guards ([LIVE-BACKUP.md](LIVE-BACKUP.md), #214).
- **`open(address)`**, optional: opens a database that a restore brings back and that is not open
  yet, with the host's own options (encryption, an access controller, `sync: false`). By default
  `orbitdb.open(address)`.
- **`unlock()`**: see the next section.
- **`providers`**: `aleph`, `pinata`, `lighthouse` and `memory` are built in. A host adds its own
  as `{ kind, create(context), secret?, transport? }`. `create` gets `{ secret, signer, owner,
  channel, ref, options }` and returns a backend. A file to download and a restore from a peer are
  #215, not here.
- **`storage`**: `{ get, set, remove }`, synchronous like `localStorage` or with promises.
- **`mode`**: `manual` (the default) or `live`.
- **`owner`**, optional: on Aleph, the account that pays when it is not the signer itself. It
  grants the signer STORE first (`createAlephAuthorizer`, #145). `setOwner()` changes it later.
- **`options`**: per store, passed to its driver. `aleph` also takes `confirm: { timeout,
  interval }` for following a pending STORE, and `memory` takes `store` (a `Map`) to share one
  between two controllers.

## The package still holds no keys

`unlock()` belongs to the host and answers with functions:

| field | what it is |
| --- | --- |
| `seal(plaintext)` → `{ ciphertext, iv }` and `unseal(ciphertext, iv)` → plaintext | the shape `withEncryption` takes |
| or `key` | a non-extractable AES-GCM `CryptoKey`; the controller seals with it through WebCrypto |
| `refFor(address)`, optional | the name of a database's chain at the store, so the chains of one account stay apart |
| `signer`, Aleph only | `{ address, sign(text) }`, `personal_sign`: it signs the STOREs and FORGETs |

Bytes are refused: a `Uint8Array` or `ArrayBuffer` anywhere in the answer fails `unlock()`, and so
does an extractable key. The controller never sees a PRF output or a private key. How a host gets
there is its own business. `archived01` derives the AES key, the chain ref and an Aleph account
from a passkey's PRF output (`keys.js`, HKDF, secp256k1 through `viem`). That derivation stays in
the app, because WebCrypto has no secp256k1.

`lock()` drops what `unlock()` gave, and stops a live archive.

## Nothing unsealed in storage

Every value the controller writes through `storage` is sealed with the same `seal`:

- the chain's state: the sequence, and the heads that were shipped;
- the choice of store and the owner;
- a service's secret: a Pinata JWT, a Lighthouse key.

The entry is `sealed:v1:<iv>.<ciphertext>`, under a name like `pad:archive:state:aleph:<payer>:<ref>`.
The names say which app, which store and which chain, but not what is in the entry. A value sealed
with another key reads as absent. `setSecret(kind, secret)` stores a secret, `hasSecret(kind)` says
whether one is there, and an empty secret removes it.

Every increment is sealed before it leaves the device, through `withEncryption`. A store holds
ciphertext only.

## Two modes, one chain

Both modes ship increments ([LIVE-BACKUP.md](LIVE-BACKUP.md)): what was written since the last
one, as one small CAR.

- **`manual`**: `backupNow()` ships one increment and answers with what went out, or `null` when
  nothing was new. pad wants this one.
- **`live`**: `start()` runs it as `archived01` does. An increment goes out a few seconds after a
  write (`settle`, 3 s), and at least every half minute while something is pending (`every`,
  30 s). The first one goes out soon after `start()`, for what was written before. `stop()` ends
  it. `backupNow()` works in this mode too.

The state survives a restart in `storage`. On a device that has none, the store's newest increment
says where the numbering stands. A restore followed by `backupNow()` ships nothing, and the next
write goes out with the next number.

Blob names are opaque: `<app.id>-<ref>-<sequence>-<4 characters>.car`. A store sees the chain and
a number, not the database or the date.

## Aleph: the STORE, the owner, the credits

On Aleph the file and its STORE go up in one call, signed by `signer`. A STORE Aleph has not yet
decided on is followed (`waitForMessage`) before the increment counts as shipped. A refused one
(no credit, no grant) fails the backup: the state stays where it was, `error` fires once, and the
next `backupNow()` ships everything again.

With an `owner`, the STORE is the owner's. Aleph checks the owner's grant to the signer and charges
the owner. The listing then goes by the owner's account, so a second device finds the archive with
nothing but that public address and the same chain ref.

`credits()` reads the paying account's balance and credit history and estimates how long the
balance lasts. It does this the way `archived01` does: the newest expense row that has another row
at least an hour before it gives the hourly cost. Before Aleph's history covers a whole hour, the
size of the last increment gives an estimate (54 credits per MiB per day, measured 2026-10-03).
After every increment shipped to Aleph, `credits` fires again.

## Restoring

- `list({ address, scope })` answers with what the store keeps of a chain, newest first where the
  store says when: `{ id, time?, size?, itemHash? }`.
- `restore(item, { address, scope })` takes every increment up to `item` (all of them when `item`
  is `null`), merges them, puts their blocks into `orbitdb`'s blockstore and joins each database.
  A database the host has open is joined in place. Any other one is opened through `open`, after
  its blocks are in, so it opens with the network off.

A chain is named by a database's address through `refFor`. On a device with nothing open, pass the
address the host is restoring: `restore(null, { address })`. Or ask for everything the account
keeps on the channel with `scope: "account"`. Without `refFor` there is one chain per app.

Two devices number their chains on their own, so a sequence can come twice. A sequence can also be
missing. Both are joined anyway: OrbitDB's join is a merge, and refusing the rest would not bring
back what nobody has. The result names them (`duplicates`, `gaps`). An increment that is not this
key's, or not an increment, is skipped and counted (`skipped`).

What came back is not shipped again. When a watcher is running, it is rebased after the restore.
Anything written on this device and not shipped yet goes out before the restore.

## Deleting

`forget({ address, scope, reason })` deletes a chain at the store. On Aleph that is a FORGET for
each STORE on the chain, signed by `signer` (`forgetAlephStores`). On a store with `remove()` each
blob is removed. The answer counts `{ forgotten, refused, pending }`. Afterwards the chain starts
over: the next increment carries everything again.

## Events without secrets

`on(type, listener)` returns a function that removes the listener. `off(type, listener)` does the
same.

| event | detail |
| --- | --- |
| `state` | the same snapshot `status()` answers: `unlocked`, `provider`, `running`, `busy`, `sequence`, `pending`, `unconfirmed`, `failures`, `lastShipped`, `lastError`, `restored`, `credits`, `items` |
| `shipped` | `{ provider, sequence, at, bytes, entries, id, kept, status? }` |
| `restored` | `{ provider, via, increments, skipped, sequence, gaps, duplicates, databases: [{ address, joined, heads }], at }`; `via` is the way it came back: `https`, `memory`, or what a custom store says |
| `error` | `{ operation, name, message }`: `operation` is `unlock`, `backup`, `list`, `restore`, `delete` or `start` |
| `credits` | `{ address, credits, hourly, mib, days, at }` |

No detail carries a key, a secret, a signer or a database instance. `restore()` itself answers with
the databases, for the host to use.

## Not here

- The element on top, which is the next step in #211.
- Several holders, and restoring from a peer or from a file (#215).
- A full backup as the base of the chain. `buildAppBackup` ([APP-BACKUP.md](APP-BACKUP.md)) is
  that file, and the controller may take it as a base later, once chains grow long.
