/**
 * Restore an OrbitDB database from a single CID — no Storacha client.
 *
 * `restoreFromSpaceCAR` can already do this: hand it a `metadataCID` and it
 * resolves the blocks CAR out of the metadata and fetches both from public
 * gateways, with no credentials on the restoring side. The problem was never
 * the capability, it was the import — `backup-car.js` reaches into
 * `orbitdb-storacha-bridge.js`, which pulls in `@storacha/client` at module
 * level, so a peer that only ever *reads* paid for the whole backup SDK.
 *
 * Measured against a real consumer (funkpost's `mesh-todo`, 561 kB gzipped):
 * importing `restoreFromSpaceCAR` added **617 kB gzipped**; what the steps
 * below actually need adds about **11 kB**, because a consumer of this package
 * already ships `multiformats` and `@ipld/dag-cbor`, leaving `@ipld/car`.
 *
 * So this module imports no client, no space, no proof, no Helia — and no
 * logger, which is not a detail: the package's logger reaches `@libp2p/logger`,
 * and pulling a logging framework in behind a progress line would undo most of
 * the saving. Both the fetching and the logging are **injectable** instead: the
 * default fetch is `fetch` against public gateways, the default log is silence,
 * and a caller that wants either of the package's own versions passes it.
 *
 * ## Why a peer that only restores is a real shape
 *
 * Backing up needs an account. Reading a backup does not — a CID is a name that
 * anyone can resolve. Alice keeps the space; Bob has a link. Over a courier
 * where a byte is rationed this is the difference between announcing a whole
 * database and announcing where one is: a CID fits in a single LoRa frame.
 *
 * @module restore-cid
 */

import { CarReader, CarBlockIterator } from "@ipld/car";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import * as Block from "multiformats/block";
import * as dagCbor from "@ipld/dag-cbor";
import { sha256, sha512 } from "multiformats/hashes/sha2";
import { isValidMetadata } from "./backup-metadata.js";
// Re-exported below, so `restore-cid`'s surface is unchanged by the move.
import { DEFAULT_GATEWAYS, SILENT, fetchFromGateways } from "./gateway-fetch.js";

export { DEFAULT_GATEWAYS, SILENT, fetchFromGateways };

const sameBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * One spelling of a CID, so two of them can be compared.
 *
 * The same block is called `zdpuAw…` by OrbitDB, which addresses in base58btc,
 * and `bafyrei…` inside a CAR, which uses the CID's own base32. Both are the
 * same 32 bytes wearing different clothes, and comparing the strings says they
 * are different — a mistake that reads as "the block is missing" and is
 * therefore very easy to believe.
 */
const canonical = (value) => {
  try {
    return CID.parse(String(value)).toV1().toString();
  } catch {
    return null;
  }
};

/** dag-cbor. Only these blocks can be OrbitDB log entries. */
const DAG_CBOR = 0x71;

/** By multihash code, so a block can be checked against the CID that names it. */
const HASHERS = new Map([
  [sha256.code, sha256],
  [sha512.code, sha512],
]);

/**
 * Bytes against the CID that names them, or an exception.
 *
 * @param {CID} cid
 * @param {Uint8Array} bytes
 * @param {string} blame what it means when they do not match
 */
async function assertHashes(cid, bytes, blame) {
  const hasher = HASHERS.get(cid.multihash.code);
  // Refused rather than waved through: a hash we cannot compute is a block we
  // cannot vouch for, and silently accepting it would defeat the point.
  if (!hasher) {
    throw new Error(
      `Block ${cid} uses multihash 0x${cid.multihash.code.toString(16)}, which this reader cannot verify`,
    );
  }
  const digest = await hasher.digest(bytes);
  if (!sameBytes(digest.digest, cid.multihash.digest)) {
    throw new Error(`Block ${cid} does not hash to its own CID — ${blame}`);
  }
}

/**
 * Every block in a CAR, by CID string — each one checked against its own name.
 *
 * **`CarReader` does not do this**, and the omission is easy to miss because it
 * looks like it must: it hands back whatever CID the file claims for whatever
 * bytes sit next to it, unverified. A CAR can therefore carry a block labelled
 * with one CID and containing something else entirely, and a restore would put
 * the attacker's bytes into the blockstore under a name the application trusts.
 *
 * That risk used to be bounded by where the bytes came from — your own space,
 * on a service you had an account with. This module deliberately removed that
 * boundary: it fetches from public gateways and takes an injected fetch, so the
 * bytes can come from anywhere. Verification is what makes that safe, and it is
 * the property worth having rather than a mitigation: **once every block is
 * checked against its CID, where it came from stops mattering.** A hostile
 * mirror, a stale gateway, a file on a USB stick — none of them can forge a
 * block, only fail to provide one.
 *
 * @param {Uint8Array} carBytes
 * @param {Object} [options]
 * @param {boolean} [options.verify=true] Only turn this off for bytes you
 *   produced yourself and have not let out of your sight.
 * @returns {Promise<Map<string, { bytes: Uint8Array }>>}
 */
export async function readBlocksFromCAR(carBytes, { verify = true } = {}) {
  const reader = await CarReader.fromBytes(carBytes);
  const blocks = new Map();

  for await (const block of reader.blocks()) {
    const name = block.cid.toString();

    if (verify) {
      await assertHashes(block.cid, block.bytes, "the CAR has been tampered with");
    }

    blocks.set(name, { bytes: standalone(block.bytes) });
  }

  return blocks;
}

/**
 * The heads of a hash-linked log: entries nothing else points back to.
 *
 * Derived from the blocks rather than carried in the metadata, because the
 * blocks are the truth and a stated head can be stale. A block counts as a log
 * entry only if it is dag-cbor *and* carries a signature, key and identity —
 * the manifest and the access controller are dag-cbor too.
 */
/**
 * Which database each entry block belongs to.
 *
 * A log entry names its database in `id`, so a block only has to reach the log
 * storage of that one database. Writing every block to every database — which
 * is what this used to do — multiplies the writes by the number of databases,
 * and in a browser each of those is an IndexedDB transaction: 2 000 entries in
 * nine databases meant 18 099 writes where 2 011 blocks exist (issue #152).
 *
 * Blocks that are not entries (manifest, access controller, identity) and
 * entries nothing here can read (an encrypted database hides `id`) are left
 * out: they are already in the blockstore, which the log reads through.
 *
 * The CAR was verified block by block on the way in, so this decodes without
 * hashing again.
 */
/**
 * The same bytes, owning their buffer.
 *
 * A CAR arrives as one `ArrayBuffer` and `CarReader` hands out each block as a
 * view into it. IndexedDB's structured clone stores *the buffer behind a view*,
 * not the view — so writing the 2 016 blocks of a 3.7 MB backup wrote 3.7 MB
 * apiece, some 7.5 GB in all, and the browser refused everything past about
 * block 500. The copy costs one pass over bytes that are going to disk anyway.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} `bytes` itself when it already owns its buffer
 */
export function standalone(bytes) {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : new Uint8Array(bytes);
}

export function entryDatabaseId(bytes) {
  let value;
  try {
    value = dagCbor.decode(bytes);
  } catch {
    return null;
  }
  // An entry carries a signature, the signer's key and its identity; a
  // manifest, an access controller or an identity block carries none of them.
  if (!value?.sig || !value?.key || !value?.identity) return null;
  return typeof value.id === "string" ? value.id : null;
}

function entryBlocksByDatabase(blocks) {
  const byDatabase = new Map();
  for (const [cidString, { bytes }] of blocks) {
    let cid;
    try {
      cid = CID.parse(cidString);
    } catch {
      continue;
    }
    if (cid.code !== DAG_CBOR) continue;

    const id = entryDatabaseId(bytes);
    if (id === null) continue;

    const forDatabase = byDatabase.get(id) ?? [];
    // The log addresses blocks in base58btc, the CAR names them in base32.
    forDatabase.push([cid.toV1().toString(base58btc), bytes]);
    byDatabase.set(id, forDatabase);
  }
  return byDatabase;
}

async function headsIn(blocks) {
  const entries = [];
  const pointedAt = new Set();

  for (const [cidString, { bytes }] of blocks) {
    let cid;
    try {
      cid = CID.parse(cidString);
    } catch {
      continue;
    }
    if (cid.code !== DAG_CBOR) continue;

    try {
      const { value } = await Block.decode({ cid, bytes, codec: dagCbor, hasher: sha256 });
      if (!value?.sig || !value?.key || !value?.identity) continue;
      entries.push({ hash: cid.toV1().toString(base58btc), value });
      if (Array.isArray(value.next)) for (const next of value.next) pointedAt.add(next);
    } catch {
      /* not a block we can read; the CAR may hold more than this log */
    }
  }

  return entries.filter((entry) => !pointedAt.has(entry.hash));
}

/**
 * Restore from the CID of a CAR backup's metadata: every database it names
 * (`restoreFromBlocks` does the work once the blocks are fetched).
 *
 * Everything hangs off that one CID: the metadata names the CAR, the CAR holds
 * the blocks, and the blocks carry their own addresses. Nothing here talks to
 * Storacha, so the caller needs no space, key or proof — only a way to fetch
 * bytes, which by default is `fetch` against public gateways.
 *
 * **The returned `database` replaces any handle the caller already held on this
 * address.** The log has to be reopened to read the blocks put underneath it,
 * and `orbitdb.open` hands out one instance per address — so the instance that
 * gets closed here is the caller's own, and writing through it afterwards fails
 * on an aborted signal.
 *
 * @param {Object} orbitdb an OrbitDB instance to restore into
 * @param {Object} options
 * @param {string} options.metadataCID the pointer — what `backupDatabaseCAR`
 *   returns as `backupFiles.metadataCID`
 * @param {string[]} [options.gateways]
 * @param {number} [options.timeout] per request, in ms
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.verify=true] Check every block against its own
 *   CID, and that the CAR really holds the manifest this backup names. Leaving
 *   it on is what makes an untrusted source acceptable.
 * @param {{ info: Function, warn: Function, debug: Function }} [options.log]
 *   where to report progress; silent unless given. Pass the package's own
 *   `logger` for the verbose behaviour `restoreFromSpaceCAR` has.
 * @param {(cid: string, options: Object) => Promise<Uint8Array>} [options.fetchBytes]
 *   how to resolve a CID. Injected rather than imported so that a caller with
 *   its own IPFS node can use it without every caller bundling one.
 * @param {Object} [options.open] options for `orbitdb.open`, merged over the
 *   type the backup names. A node without pubsub needs `{ sync: false }` here:
 *   OrbitDB's Sync subscribes on open, and on a libp2p built without a pubsub
 *   service that throws before the database is ever handed back.
 * @returns {Promise<{ address: string, database: Object, blocks: number,
 *   entries: number, heads: number, joined: number, databases: Object[] }>}
 *   the first database's at the top, as a one-database backup always had it;
 *   `databases` lists them all
 */
export async function restoreFromCID(orbitdb, options = {}) {
  const { metadataCID, fetchBytes = fetchFromGateways, log = SILENT, verify = true, open = {}, ...rest } = options;

  if (!orbitdb?.ipfs?.blockstore) throw new Error("An OrbitDB instance is required");
  if (!metadataCID) throw new Error("A metadataCID is required");

  log.info(`🔄 Restoring from ${metadataCID}`);

  // 1 · the metadata names everything else
  const metadataBytes = await fetchBytes(metadataCID, { ...rest, log });
  let metadata;
  try {
    metadata = JSON.parse(new TextDecoder().decode(metadataBytes));
  } catch (error) {
    throw new Error(`Backup metadata at ${metadataCID} is not JSON: ${error.message}`, { cause: error });
  }
  if (!isValidMetadata(metadata)) throw new Error("Invalid backup metadata");

  // Everything the metadata must name, checked before anything is downloaded —
  // a CAR is the large fetch here, and finding out afterwards that there is no
  // address to open it into wastes the whole transfer.
  const carCID = metadata.carCID;
  if (!carCID) throw new Error("Backup metadata names no CAR file");
  assertRestorable(metadata);

  // 2 · the CAR holds the blocks, and each one is checked against its own CID
  const blocks = await readBlocksFromCAR(await fetchBytes(carCID, { ...rest, log }), { verify });
  log.info(`   ✅ ${blocks.size} blocks`);

  // 3 · every database the metadata names
  const restored = await restoreFromBlocks(orbitdb, blocks, metadata, { log, verify, open });
  const [first] = restored.databases;

  // The one-database answer this always gave, and the whole list beside it.
  return {
    address: first.address,
    database: first.database,
    blocks: restored.blocks,
    entries: metadata.totalEntries ?? first.entries,
    heads: first.heads,
    joined: first.joined,
    databases: restored.databases,
  };
}

/**
 * Refuse metadata that names nothing a restore could open, and say which kind
 * it is. `isValidMetadata` also accepts the older `{ root, path }` shape, which
 * predates CAR backups and has no address to open.
 */
function assertRestorable(metadata) {
  const dbs = metadata.databases ?? [];
  if (dbs.length === 0) throw new Error("Backup metadata names no database");
  if (!dbs.every((db) => db?.address)) {
    throw new Error("This is a pre-CAR backup; restoreFromCID needs a CAR backup");
  }
}

/**
 * Restore every database a backup names, from blocks already in hand.
 *
 * `restoreFromCID` fetches and then calls this. An application that holds the
 * blocks some other way — a backup it sealed itself and has just opened, a file
 * on a USB stick, several small CARs written as it went — calls it directly.
 * The blocks are checked against the metadata, never trusted for it: each
 * database's manifest must be among them.
 *
 * Per database: the blocks go into the blockstore (once, for all of them) and
 * into that database's own log storage (its dag-cbor blocks only — a receipt
 * file's raw chunks are no log's business); the database is reopened so the
 * log reads what was put underneath it; and its heads are joined. The heads
 * are the ones the metadata states, or — for metadata that states none — the
 * entries of this log nothing else points back to.
 *
 * **Each returned `database` replaces any handle the caller held on that
 * address**, for the reason `restoreFromCID` gives.
 *
 * @param {Object} orbitdb an OrbitDB instance to restore into
 * @param {Map<string, { bytes: Uint8Array }>} blocks by CID string, in any base —
 *   what `readBlocksFromCAR` returns
 * @param {Object} metadata as `bundleDatabases` or `backupDatabaseCAR` write it
 * @param {Object} [options]
 * @param {boolean} [options.verify=true] each database's manifest must be among the blocks
 * @param {{ info: Function, warn: Function, debug: Function }} [options.log]
 * @param {Object} [options.open] options for `orbitdb.open`, merged over the type
 *   the backup names (a node without pubsub needs `{ sync: false }`)
 * @param {(progress: { stage: "database", index: number, total: number,
 *   address: string, joined: number, heads: number }) => void} [options.onProgress]
 * @param {((cid: string) => Promise<Uint8Array>) | null} [options.fetchBytes] a
 *   second source for a head block the blocks do not carry — `fetchFromGateways`
 *   bound to the gateways an application is willing to ask. Off by default: a
 *   restore that reaches the network unasked is not something an offline-first
 *   application can allow. Whatever comes back is checked against its CID.
 * @param {boolean} [options.requireHeads=false] throw `MissingHeadsError` when a
 *   head the metadata names cannot be supplied — before `beforeJoin`, so a
 *   caller that closes its databases there still has them
 * @param {() => Promise<void>|void} [options.beforeJoin] called once the blocks
 *   are in the blockstore and before any database is opened — where a caller
 *   that must close its own handles does it, late enough that a refused block
 *   has already thrown and left those handles alone
 * @throws {Error} `BlocksNotStoredError` when the blockstore refuses any block,
 *   before `beforeJoin` and before anything is opened
 * `missingHeads` are the heads the metadata names that neither the blocks nor
 * the second source could supply: not an error here, because a caller may know
 * the database is reachable another way, but never silence either.
 *
 * @returns {Promise<{ blocks: number, missingHeads: string[], databases: { address: string, name?: string,
 *   database: Object, entries: number|null, heads: number, joined: number }[] }>}
 */
export async function restoreFromBlocks(orbitdb, blocks, metadata, options = {}) {
  const { log = SILENT, verify = true } = options;
  if (!orbitdb?.ipfs?.blockstore) throw new Error("An OrbitDB instance is required");
  if (!(blocks instanceof Map)) throw new Error("blocks must be a Map");
  if (!isValidMetadata(metadata)) throw new Error("Invalid backup metadata");
  assertRestorable(metadata);

  // The blocks verify individually; this is what ties them to *this* backup.
  // Without it a CAR full of perfectly valid blocks from some other database
  // would restore happily, because every block would be honest about itself.
  const present = new Set([...blocks.keys()].map(canonical));
  if (verify) {
    for (const db of metadata.databases) {
      const manifestCID = db.manifestCID ?? metadata.manifestCID;
      if (!manifestCID) continue;
      const wanted = canonical(manifestCID);
      if (!wanted || !present.has(wanted)) {
        throw new Error(`The CAR does not contain the manifest ${manifestCID} that this backup names`);
      }
    }
  }

  // Into the blockstore, where Helia looks — once, whatever the databases.
  let stored = 0;
  /** @type {string[]} */
  const refused = [];
  for (const [cidString, { bytes }] of blocks) {
    try {
      await orbitdb.ipfs.blockstore.put(CID.parse(cidString), standalone(bytes));
      stored++;
    } catch (error) {
      if (refused.length < 3) refused.push(`${cidString.slice(0, 12)}…: ${error.message}`);
      log.warn(`   ⚠️ could not store ${cidString.slice(0, 12)}…: ${error.message}`);
    }
  }
  // A block that did not land is a head the log will later look for, not find,
  // and wait out on the network — twenty seconds of silence per head, ending
  // in a complaint about the entry rather than about the storage. A browser
  // whose quota is spent arrives here with most of the backup refused. Say so
  // now, while the caller's databases are all still open.
  if (stored !== blocks.size) {
    const error = new Error(
      `The blockstore took ${stored} of ${blocks.size} blocks; the rest were refused: ${refused.join("; ")}`,
    );
    error.name = "BlocksNotStoredError";
    Object.assign(error, { stored, total: blocks.size, refused });
    throw error;
  }

  const found = metadata.databases.some((db) => !Array.isArray(db.heads)) ? await headsIn(blocks) : [];
  const byCanonical = new Map([...blocks].map(([name, block]) => [canonical(name), block]));
  const entryBlocks = entryBlocksByDatabase(blocks);

  return joinDatabases(orbitdb, metadata, options, {
    stored,
    found,
    has: (name) => byCanonical.has(name),
    get: (name) => byCanonical.get(name)?.bytes,
    remember: (name, bytes) => byCanonical.set(name, { bytes }),
    entriesOf: (address) => entryBlocks.get(address) ?? [],
  });
}

/**
 * The second half of a restore, whatever holds the blocks: a Map
 * ({@link restoreFromBlocks}) or the blockstore they were streamed into
 * ({@link restoreFromStoredBlocks}). Every block is in the blockstore by now.
 *
 * @param {Object} orbitdb
 * @param {Object} metadata
 * @param {Object} options as `restoreFromBlocks` takes them
 * @param {{ stored: number, found: any[], has(name: string): boolean | Promise<boolean>,
 *   get(name: string): Uint8Array | undefined | Promise<Uint8Array | undefined>,
 *   remember(name: string, bytes: Uint8Array): void,
 *   entriesOf(address: string): [string, Uint8Array | null][] }} source
 */
async function joinDatabases(orbitdb, metadata, options, source) {
  const { log = SILENT, open = {}, onProgress, beforeJoin, fetchBytes = null, requireHeads = false } = options;
  const { found } = source;

  // A head the blocks do not carry used to be dropped here without a word, so
  // a backup missing one came back "restored" with nothing joined. Name it —
  // and, when the caller offered a second source, ask that source for it. The
  // bytes are checked against the CID that asked for them before they are
  // believed, so a gateway is a convenience here and never a party to trust.
  /** @type {string[]} */
  const missingHeads = [];
  for (const dbInfo of metadata.databases) {
    for (const hash of Array.isArray(dbInfo.heads) ? dbInfo.heads : []) {
      const name = canonical(hash);
      if (name && (await source.has(name))) continue;
      if (!name || !fetchBytes) {
        missingHeads.push(String(hash));
        continue;
      }
      try {
        const cid = CID.parse(name);
        const bytes = standalone(await fetchBytes(name));
        await assertHashes(cid, bytes, "the second source answered with something else");
        await orbitdb.ipfs.blockstore.put(cid, bytes);
        source.remember(name, bytes);
        log.info(`   ↓ head ${name.slice(0, 12)}… came from the second source`);
      } catch (error) {
        missingHeads.push(String(hash));
        log.warn(
          `   ⚠️ head ${String(hash).slice(0, 12)}… is not in the backup and could not be fetched: ${error.message}`,
        );
      }
    }
  }

  // An application whose books are replaced by this restore cannot live with a
  // partial one: better to refuse now, while its databases are still open and
  // still hold what they had. Off by default, because a caller that replicates
  // may well reach the rest another way.
  if (requireHeads && missingHeads.length) {
    const error = new Error(
      `The backup names ${missingHeads.length} head${missingHeads.length === 1 ? "" : "s"} ` +
        `that neither it nor a second source could supply: ` +
        missingHeads.map((h) => `${String(h).slice(0, 12)}…`).join(", "),
    );
    error.name = "MissingHeadsError";
    Object.assign(error, { missingHeads });
    throw error;
  }

  // Every block is in the blockstore, every head the metadata names is in hand,
  // and nothing has been opened yet: the one moment at which a caller can
  // safely close what it holds open. Later than it used to be, deliberately —
  // asking a second source for a missing head can fail, and a caller's books
  // should not already be shut when it does.
  await beforeJoin?.();

  // A write list that is a database of its own (OrbitDBAccessController) is
  // not opened here: the database it guards opens it, through the controller
  // the application registered — a sealed list sealed, its heads where that
  // application keeps them. Its entries are joined into that instance, before
  // the guarded database's own heads, whose writers its grants admit (#214).
  const described = new Set(metadata.databases.map((d) => String(d.address)));
  const writeLists = new Set(
    metadata.databases
      .map((d) => (d.accessController ? String(d.accessController) : null))
      .filter((address) => address && described.has(address)),
  );

  /** Its own entries, into its own log storage — the blockstore holds all of them already. */
  const copyEntries = async (database, address) => {
    const mine = source.entriesOf(address);
    for (const [hash, held] of mine) {
      try {
        const bytes = held ?? (await source.get(canonical(hash)));
        if (!bytes) throw new Error("the block is not in the blockstore");
        await database.log.storage.put(hash, standalone(bytes));
      } catch (error) {
        log.warn(`   ⚠️ could not copy ${hash.slice(0, 12)}… to log storage: ${error.message}`);
      }
    }
    return mine.length;
  };

  /** Tell the log where its history ends. */
  const joinHeads = async (database, dbInfo) => {
    const heads = Array.isArray(dbInfo.heads)
      ? (await Promise.all(dbInfo.heads.map((hash) => headFrom(source, hash)))).filter(Boolean)
      : found.filter((head) => head.value.id === dbInfo.address || metadata.databases.length === 1);
    let joined = 0;
    for (const head of heads) {
      try {
        // The log decodes its own entry: an encrypted database's entry is not
        // the raw dag-cbor fields, and joining those throws (an `undefined`
        // the IPLD data model refuses). The raw fields stay as the fallback for
        // a log storage that does not have the block.
        const entry = await database.log.get(head.hash).catch(() => undefined);
        const { v, id, key, sig, next, refs, clock, payload, identity } = head.value;
        if (await database.log.joinEntry(entry ?? { hash: head.hash, v, id, key, sig, next, refs, clock, payload, identity })) {
          joined++;
        }
      } catch (error) {
        log.warn(`   ⚠️ could not join head ${head.hash.slice(0, 12)}…: ${error.message}`);
      }
    }
    return { joined, heads: heads.length };
  };

  const databases = [];
  const report = (dbInfo, database, { joined, heads }) => {
    log.info(`✅ Restored ${dbInfo.address} — ${joined}/${heads} heads`);
    onProgress?.({
      stage: "database",
      index: metadata.databases.indexOf(dbInfo),
      total: metadata.databases.length,
      address: dbInfo.address,
      joined,
      heads,
    });
    const restored = {
      address: dbInfo.address,
      name: dbInfo.name,
      database,
      entries: dbInfo.entryCount ?? null,
      heads,
      joined,
    };
    const known = databases.findIndex((d) => d.address === dbInfo.address);
    if (known === -1) databases.push(restored);
    else databases[known] = { ...restored, joined: databases[known].joined + joined };
  };

  for (const dbInfo of metadata.databases) {
    if (writeLists.has(String(dbInfo.address))) continue;

    let database = await orbitdb.open(dbInfo.address, { type: dbInfo.type, ...open });
    if ((await copyEntries(database, dbInfo.address)) > 0) {
      // Reopened so the log reads what we just put underneath it.
      await database.close();
      database = await orbitdb.open(dbInfo.address, { type: dbInfo.type, ...open });
    }

    // Its write list: the instance its controller opened, which `open` hands
    // back for that address — joined after the reopen above, which closes
    // the list with the database, and without closing it again.
    const listInfo = dbInfo.accessController
      ? metadata.databases.find((d) => String(d.address) === String(dbInfo.accessController))
      : undefined;
    if (listInfo) {
      const list = await orbitdb.open(listInfo.address, {
        type: listInfo.type,
        ...(open.sync === undefined ? {} : { sync: open.sync }),
      });
      await copyEntries(list, listInfo.address);
      report(listInfo, list, await joinHeads(list, listInfo));
    }

    report(dbInfo, database, await joinHeads(database, dbInfo));
  }

  // In the order the backup names them, whatever order they were joined in.
  const order = new Map(metadata.databases.map((d, i) => [String(d.address), i]));
  databases.sort((a, b) => order.get(String(a.address)) - order.get(String(b.address)));
  return { blocks: source.stored, databases, missingHeads };
}


/** Whatever a blockstore's `get` gives, as bytes: Helia's answers with them, or with their pieces. */
async function bytesFrom(got) {
  const value = await got;
  if (value instanceof Uint8Array) return value;
  const parts = [];
  let total = 0;
  for await (const part of value) {
    parts.push(part);
    total += part.length;
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * A CAR as it arrives: its roots, known from the first bytes, and its blocks
 * one at a time — each checked against its own CID, as {@link readBlocksFromCAR}
 * checks them, and none kept (#187).
 *
 * @param {AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array} source
 * @param {Object} [options]
 * @param {boolean} [options.verify=true] see {@link readBlocksFromCAR}
 * @returns {Promise<{ roots: CID[], blocks(): AsyncGenerator<{ cid: CID, bytes: Uint8Array }> }>}
 */
export async function openCARStream(source, { verify = true } = {}) {
  const chunks =
    source instanceof Uint8Array
      ? (async function* () {
          yield source;
        })()
      : source;
  const reader = await CarBlockIterator.fromIterable(chunks);
  return {
    roots: await reader.getRoots(),
    async *blocks() {
      for await (const block of reader) {
        if (verify) await assertHashes(block.cid, block.bytes, "the CAR has been tampered with");
        yield { cid: block.cid, bytes: block.bytes };
      }
    },
  };
}

/**
 * @typedef {object} StoredBlocks what {@link storeBlocksFromCAR} knows of a CAR
 *   it put into a blockstore: names, never bytes
 * @property {string[]} roots the CAR's roots, CIDv1
 * @property {number} blocks how many it stored
 * @property {number} bytes their bytes
 * @property {Set<string>} names every block's CID, CIDv1 in its own base
 * @property {Map<string, string[]>} entries by database address, the hashes
 *   (base58btc, as a log names them) of the log entries that say which
 *   database they are of; an encrypted database's entries say nothing and
 *   are read through the blockstore
 */

/**
 * Put a CAR's blocks into a blockstore as they arrive, keeping only their
 * names (#187).
 *
 * {@link readBlocksFromCAR} answers with every block in a Map, and
 * {@link restoreFromBlocks} then copies them into the blockstore: the backup
 * twice in memory. Here a block is checked, stored and let go, so the memory
 * a restore needs is a block's and a list of CIDs, whatever the backup's size.
 * Hand the result to {@link restoreFromStoredBlocks}; several CARs (a base and
 * its increments) go into one result through `into`.
 *
 * A block the blockstore refuses ends it at once (`BlocksNotStoredError`), as
 * a browser whose quota is spent refuses all that follow. What was stored
 * before stays: content-addressed blocks nothing points at yet.
 *
 * @param {Object} blockstore a Helia blockstore, e.g. `orbitdb.ipfs.blockstore`
 * @param {AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array} source the CAR
 * @param {Object} [options]
 * @param {boolean} [options.verify=true]
 * @param {StoredBlocks} [options.into] add to what an earlier CAR left
 * @param {(block: { cid: CID, bytes: Uint8Array }, about: { roots: CID[], index: number }) => void | Promise<void>} [options.onBlock]
 *   sees each block before it is stored, and may throw to refuse the CAR: the
 *   place to read a manifest (a root) and decide whether the rest is wanted
 * @param {(progress: { stage: "stored", blocks: number, bytes: number }) => void} [options.onProgress]
 *   after each block, counted over `into` as well
 * @returns {Promise<StoredBlocks>}
 */
export async function storeBlocksFromCAR(blockstore, source, { verify = true, into, onBlock, onProgress } = {}) {
  if (typeof blockstore?.put !== "function") throw new Error("A blockstore is required");
  const car = await openCARStream(source, { verify });
  return storeBlocks(blockstore, car.blocks(), { roots: car.roots, into, onBlock, onProgress });
}

/**
 * {@link storeBlocksFromCAR} for blocks that are not in a CAR any more: put
 * into the blockstore one at a time, their names kept. For a caller that
 * opened a file whole (a backup sealed in one piece) and wants it in the same
 * {@link StoredBlocks} as the files it streamed.
 *
 * The blocks are taken as they are: check them first (`readBlocksFromCAR`,
 * `openCARStream`).
 *
 * @param {Object} blockstore
 * @param {AsyncIterable<{ cid: CID, bytes: Uint8Array }> | Iterable<{ cid: CID, bytes: Uint8Array }>} blocks
 * @param {Object} [options] as there
 * @param {StoredBlocks} [options.into]
 * @param {(block: { cid: CID, bytes: Uint8Array }, about: { roots: CID[], index: number }) => void | Promise<void>} [options.onBlock]
 * @param {(progress: { stage: "stored", blocks: number, bytes: number }) => void} [options.onProgress]
 * @param {CID[]} [options.roots] what the blocks' file names as its roots
 * @returns {Promise<StoredBlocks>}
 */
export async function storeBlocks(blockstore, blocks, { roots = [], into, onBlock, onProgress } = {}) {
  if (typeof blockstore?.put !== "function") throw new Error("A blockstore is required");
  const stored = into ?? { roots: [], blocks: 0, bytes: 0, names: new Set(), entries: new Map() };
  for (const root of roots) {
    const name = root.toV1().toString();
    if (!stored.roots.includes(name)) stored.roots.push(name);
  }
  let index = 0;
  for await (const block of blocks) {
    await onBlock?.(block, { roots, index });
    index++;
    const name = block.cid.toV1().toString();
    try {
      await blockstore.put(block.cid, standalone(block.bytes));
    } catch (cause) {
      const error = new Error(
        `The blockstore took ${stored.blocks} blocks and refused the next: ${name.slice(0, 12)}…: ${cause.message}`,
        { cause },
      );
      error.name = "BlocksNotStoredError";
      Object.assign(error, { stored: stored.blocks, refused: [`${name.slice(0, 12)}…: ${cause.message}`] });
      throw error;
    }
    if (!stored.names.has(name)) {
      stored.names.add(name);
      if (block.cid.code === DAG_CBOR) {
        const id = entryDatabaseId(block.bytes);
        if (id !== null) {
          const hashes = stored.entries.get(id) ?? [];
          hashes.push(block.cid.toV1().toString(base58btc));
          stored.entries.set(id, hashes);
        }
      }
    }
    stored.blocks++;
    stored.bytes += block.bytes.length;
    onProgress?.({ stage: "stored", blocks: stored.blocks, bytes: stored.bytes });
  }
  return stored;
}

/**
 * {@link restoreFromBlocks} for blocks that are in the blockstore already,
 * put there by {@link storeBlocksFromCAR}: each database reopened and joined
 * at its heads, the blocks read back one at a time where one is needed.
 *
 * The metadata must state every database's heads, as `bundleDatabases` and
 * the increments write it: deriving them means reading every entry, which is
 * what this exists to avoid.
 *
 * @param {Object} orbitdb
 * @param {StoredBlocks} stored
 * @param {Object} metadata
 * @param {Object} [options] as {@link restoreFromBlocks} takes them
 * @returns {ReturnType<typeof restoreFromBlocks>}
 */
export async function restoreFromStoredBlocks(orbitdb, stored, metadata, options = {}) {
  const { verify = true } = options;
  const blockstore = orbitdb?.ipfs?.blockstore;
  if (!blockstore) throw new Error("An OrbitDB instance is required");
  if (!(stored?.names instanceof Set)) throw new Error("stored must be what storeBlocksFromCAR returned");
  if (!isValidMetadata(metadata)) throw new Error("Invalid backup metadata");
  assertRestorable(metadata);
  if (!metadata.databases.every((db) => Array.isArray(db.heads))) {
    throw new Error("A streamed restore needs metadata that states each database's heads");
  }
  if (verify) {
    for (const db of metadata.databases) {
      const manifestCID = db.manifestCID ?? metadata.manifestCID;
      if (!manifestCID) continue;
      const wanted = canonical(manifestCID);
      if (!wanted || !stored.names.has(wanted)) {
        throw new Error(`The CAR does not contain the manifest ${manifestCID} that this backup names`);
      }
    }
  }
  /** @type {Map<string, Uint8Array>} heads a second source supplied */
  const fetched = new Map();
  return joinDatabases(orbitdb, metadata, options, {
    stored: stored.blocks,
    found: [],
    has: (name) => stored.names.has(name) || fetched.has(name),
    get: async (name) =>
      fetched.get(name) ??
      (stored.names.has(name) ? bytesFrom(blockstore.get(CID.parse(name))).catch(() => undefined) : undefined),
    remember: (name, bytes) => fetched.set(name, bytes),
    entriesOf: (address) => (stored.entries.get(address) ?? []).map((hash) => [hash, null]),
  });
}

/** A stated head, decoded from the blocks; null when the blocks lack it. */
async function headFrom(source, hash) {
  const name = canonical(hash);
  const bytes = name ? await source.get(name) : undefined;
  if (!bytes) return null;
  const cid = CID.parse(name);
  const { value } = await Block.decode({ cid, bytes, codec: dagCbor, hasher: sha256 });
  return { hash: cid.toV1().toString(base58btc), value };
}

export default {
  restoreFromCID,
  restoreFromBlocks,
  restoreFromStoredBlocks,
  storeBlocksFromCAR,
  storeBlocks,
  openCARStream,
  fetchFromGateways,
  readBlocksFromCAR,
  DEFAULT_GATEWAYS,
  SILENT,
};
