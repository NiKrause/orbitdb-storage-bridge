/**
 * @fileoverview A database whose write list is a database of its own, backed
 * up and put back on a device that has nothing (#214).
 *
 * `OrbitDBAccessController` keeps the write list in a second database, a
 * keyvalue store, and the guarded database's manifest names it as
 * `/orbitdb/<cid>`. Backups used to strip `/ipfs/` from that name, find
 * nothing under what was left, and go out without the list: on a device that
 * has nothing, the database then does not open, and if it did, every entry of
 * a granted writer would be refused. Le-Space/pad's private projects are made
 * this way.
 *
 * The shape here: alice owns a project and grants bob write access; bob
 * writes; alice backs it up. Bob's replacement device (the same derived key,
 * a fresh node) restores it, finds the grant, finds his old entry verified,
 * and writes on. Real OrbitDB and Helia, offline.
 */

import {
  jest,
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
} from "@jest/globals";
import {
  createOrbitDB,
  Identities,
  KeyStore,
  MemoryStorage,
  OrbitDBAccessController,
} from "@orbitdb/core";
import { createHash } from "node:crypto";
import { createMemoryBackend } from "../lib/backends/memory.js";
import {
  bundleDatabases,
  extractDatabaseBlocks,
} from "../lib/extract-blocks.js";
import { restoreFromBlocks } from "../lib/restore-cid.js";
import {
  createLiveBackup,
  readIncrement,
  restoreFromIncrements,
  joinIncrements,
} from "../lib/live-backup.js";
import {
  buildAppBackup,
  openAppBackup,
  restoreAppBackup,
  restoreAppBackupStream,
} from "../lib/app-backup.js";
import { createHeliaOrbitDB, cleanupOrbitDBDirectories } from "../lib/utils.js";
import { readBlockBytes } from "../lib/block-bytes.js";

jest.setTimeout(240_000);

const OFFLINE = { useBootstrap: false, useDHT: false, autoDial: false };
const IDENTITY_ID = "the-writer";
const APP = "acl-test";
const key = globalThis.crypto.getRandomValues(new Uint8Array(32));

/** What a passkey-derived signing key looks like from here: 32 deterministic bytes. */
const signingKeyFrom = (label) =>
  new Uint8Array(createHash("sha256").update(`signing key: ${label}`).digest());

/**
 * An OrbitDB whose identity is derived from a key rather than generated: two
 * of these with the same key are the same writer on machines that never met
 * (restored-can-write.test.js explains the two `addKey` calls).
 */
async function withDerivedIdentity(helia, label, suffix) {
  const signingKey = signingKeyFrom(label);
  const keystore = await KeyStore({ storage: await MemoryStorage() });
  await keystore.addKey(IDENTITY_ID, { privateKey: signingKey });
  const seeded = await keystore.getKey(IDENTITY_ID);
  const derivedId = [...seeded.publicKey.raw]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  await keystore.addKey(derivedId, { privateKey: signingKey });
  const identities = await Identities({ keystore, ipfs: helia });
  const identity = await identities.createIdentity({ id: IDENTITY_ID });
  const orbitdb = await createOrbitDB({
    ipfs: helia,
    identity,
    identities,
    directory: `./orbitdb-bridge-acl-${suffix}-${Date.now()}`,
  });
  return { orbitdb, identity };
}

const sides = [];
let alice;
let bob;
let project;
let carolId;

/** Bob's replacement: the same key, a node that has never seen anything. */
async function bobsNewDevice(suffix) {
  const node = await createHeliaOrbitDB(`-acl-${suffix}`, OFFLINE);
  await node.orbitdb.stop();
  const again = await withDerivedIdentity(node.helia, "bob", suffix);
  const side = {
    helia: node.helia,
    orbitdb: again.orbitdb,
    identity: again.identity,
  };
  sides.push(side);
  return side;
}

/** The increments a memory backend holds, read back in the order they went in. */
async function incrementsIn(backend, store) {
  const out = [];
  for (const id of store.keys())
    out.push(await readIncrement(await backend.getBlob(id)));
  return out;
}

const valuesOf = async (db) => (await db.all()).map((e) => e.value);
const writersOf = async (db) => [...(await db.access.get("write"))];

/**
 * Every block one node holds, put into another: the offline stand-in for the
 * replication that would carry them, here and back.
 */
async function copyBlocks(from, to) {
  for await (const { cid } of from.blockstore.getAll()) {
    await to.blockstore.put(cid, await readBlockBytes(from.blockstore, cid));
  }
}

beforeAll(async () => {
  alice = await createHeliaOrbitDB("-acl-alice", OFFLINE);
  sides.push(alice);
  // Bob on a node of his own: OrbitDBAccessController opens the list with
  // sync on, and two OrbitDBs on one libp2p cannot both register its
  // protocol. His identity is the derived one.
  const bobsNode = await createHeliaOrbitDB("-acl-bob-first", OFFLINE);
  await bobsNode.orbitdb.stop();
  bob = await withDerivedIdentity(bobsNode.helia, "bob", "bob-first");
  bob.helia = bobsNode.helia;
  sides.push(bob);
  // Carol only lends her identity's id; she never opens a database.
  const carol = await withDerivedIdentity(alice.helia, "carol", "carol");
  sides.push(carol);
  carolId = carol.identity.id;

  project = await alice.orbitdb.open("acl-private-project", {
    type: "events",
    AccessController: OrbitDBAccessController({
      write: [alice.orbitdb.identity.id],
    }),
  });
  await project.access.grant("write", bob.identity.id);
  await project.add("written by alice");

  // Bob's side sees the grant: his copy of the list joins alice's heads.
  await copyBlocks(alice.helia, bob.helia);
  const bobsProject = await bob.orbitdb.open(project.address);
  const bobsList = await bob.orbitdb.open(project.access.address);
  const alicesList = await alice.orbitdb.open(project.access.address);
  for (const head of await alicesList.log.heads())
    await bobsList.log.joinEntry(head);
  for (const head of await project.log.heads())
    await bobsProject.log.joinEntry(head);
  const hash = await bobsProject.add("written by bob");
  // And alice's side takes bob's entry, which her list admits.
  await copyBlocks(bob.helia, alice.helia);
  await project.log.joinEntry(await bobsProject.log.get(hash));
});

afterAll(async () => {
  for (const side of sides.reverse()) {
    await side?.orbitdb?.stop?.();
    await side?.helia?.stop?.();
  }
  await cleanupOrbitDBDirectories();
});

describe("the shape", () => {
  test("the project's write list is a database of its own, and bob is on it", async () => {
    expect(project.access.type).toBe("orbitdb");
    expect(String(project.access.address)).toMatch(/^\/orbitdb\/zdpu/);
    expect(await writersOf(project)).toContain(bob.identity.id);
    expect(await valuesOf(project)).toEqual([
      "written by alice",
      "written by bob",
    ]);
  });
});

describe("increments", () => {
  let backend;
  let store;
  let live;

  test("restored on a device that has nothing: the grant is there, bob's entry verifies, and bob writes on", async () => {
    store = new Map();
    backend = createMemoryBackend({ store });
    live = createLiveBackup({
      databases: { project },
      backend,
      orbitdb: alice.orbitdb,
    });
    const shipped = await live.flush();
    expect(shipped.sequence).toBe(1);

    const [first] = await incrementsIn(backend, store);
    const described = first.manifest.metadata.databases;
    const mine = described.find((d) => d.address === project.address);
    const list = described.find(
      (d) => d.address === String(project.access.address),
    );
    expect(mine.accessController).toBe(String(project.access.address));
    expect(mine.collection).toBe("project");
    expect(list).toBeDefined();
    expect(list.type).toBe("keyvalue");
    expect(list.entries).toBeGreaterThan(0);

    const device = await bobsNewDevice("increments");
    const restored = await restoreFromIncrements(device.orbitdb, {
      increments: [first],
    });
    const db = restored.databases.find(
      (d) => d.address === project.address,
    ).database;
    expect(
      restored.databases.find((d) => d.address === list.address)?.joined,
    ).toBeGreaterThan(0);

    expect(db.access.type).toBe("orbitdb");
    expect(await writersOf(db)).toContain(bob.identity.id);
    expect(await valuesOf(db)).toEqual(["written by alice", "written by bob"]);

    await db.add("written by bob after the restore");
    expect(await valuesOf(db)).toEqual([
      "written by alice",
      "written by bob",
      "written by bob after the restore",
    ]);
  });

  test("a grant after the last increment goes out in the next one, and joins into an open project", async () => {
    // The device that restored the first increment, with the project open.
    const device = await bobsNewDevice("join");
    const [first] = await incrementsIn(backend, store);
    const restored = await restoreFromIncrements(device.orbitdb, {
      increments: [first],
    });
    const open = restored.databases.find(
      (d) => d.address === project.address,
    ).database;
    expect(await writersOf(open)).not.toContain(carolId);

    await project.access.grant("write", carolId);
    const second = await live.flush();
    expect(second?.sequence).toBe(2);
    const increments = await incrementsIn(backend, store);
    const latest = increments[1].manifest.metadata.databases;
    // Only the list has something new.
    expect(latest.map((d) => d.address)).toEqual([
      String(project.access.address),
    ]);

    await expect(joinIncrements(open, { increments })).rejects.toMatchObject({
      name: "AccessControllerNotArchivedError",
    });
    const joined = await joinIncrements(open, {
      increments,
      orbitdb: device.orbitdb,
    });
    expect(joined.accessController).toMatchObject({
      address: String(project.access.address),
      joined: 1,
    });
    expect(await writersOf(open)).toContain(carolId);
    await live.close();
  });

  test("without a way to reach the list, nothing is shipped, and the reason is named", async () => {
    const quiet = new Map();
    const errors = [];
    const without = createLiveBackup({
      databases: [project],
      backend: createMemoryBackend({ store: quiet }),
      onError: (error) => errors.push(error),
    });
    await expect(without.flush()).rejects.toMatchObject({
      name: "AccessControllerNotArchivedError",
      accessController: String(project.access.address),
    });
    expect(quiet.size).toBe(0);
    expect(errors).toHaveLength(1);
    await expect(without.start()).rejects.toMatchObject({
      name: "AccessControllerNotArchivedError",
    });
    expect(without.status().running).toBe(false);
    await without.close();
  });

  test("the list watched along with the project goes when the project is unwatched", async () => {
    const watching = createLiveBackup({
      databases: { project },
      backend: createMemoryBackend(),
      orbitdb: alice.orbitdb,
    });
    await watching.rebase();
    expect(watching.status().watched).toBe(2);
    watching.unwatch(project);
    expect(watching.status().watched).toBe(0);
    await watching.close();
  });
});

describe("an application backup", () => {
  test("in frames, restored as it arrives: the list comes back with the project", async () => {
    const { bytes, manifest } = await buildAppBackup({
      app: APP,
      databases: { project },
      orbitdb: alice.orbitdb,
      key,
    });
    const mine = manifest.metadata.databases.find(
      (d) => d.address === project.address,
    );
    expect(mine.collection).toBe("project");
    expect(mine.accessController).toBe(String(project.access.address));
    // The caller's database stays first, where a one-database reader looks.
    expect(manifest.metadata.databases[0].address).toBe(project.address);
    expect(manifest.metadata.manifestCID).toBe(mine.manifestCID);

    const device = await bobsNewDevice("app-stream");
    const restored = await restoreAppBackupStream({
      orbitdb: device.orbitdb,
      source: bytes,
      key,
      app: APP,
      addresses: { project: project.address },
    });
    expect(restored.databases.map((d) => d.address)).toEqual([
      project.address,
      String(project.access.address),
    ]);
    const db = await device.orbitdb.open(project.address);
    expect(await writersOf(db)).toContain(bob.identity.id);
    expect(await valuesOf(db)).toEqual(
      expect.arrayContaining(["written by alice", "written by bob"]),
    );
    await db.add("written by bob after the app restore");
    expect(await valuesOf(db)).toContain(
      "written by bob after the app restore",
    );
  });

  test("in one piece, through restoreFromBlocks", async () => {
    const { bytes } = await buildAppBackup({
      app: APP,
      databases: [project],
      orbitdb: alice.orbitdb,
      key,
    });
    const device = await bobsNewDevice("app-whole");
    const opened = await openAppBackup(bytes, { key, app: APP });
    await restoreAppBackup({
      orbitdb: device.orbitdb,
      opened,
      addresses: [project.address],
    });
    const db = await device.orbitdb.open(project.address);
    expect(await writersOf(db)).toContain(bob.identity.id);
    await db.add("written by bob after the whole restore");
    expect(await valuesOf(db)).toContain(
      "written by bob after the whole restore",
    );
  });
});

describe("a bundle", () => {
  test("the list listed with the others is taken as it is, without orbitdb", async () => {
    const list = await alice.orbitdb.open(project.access.address);
    const { blocks, metadata } = await bundleDatabases([project, list]);
    expect(metadata.databases.map((d) => d.address)).toEqual([
      project.address,
      list.address,
    ]);

    const device = await bobsNewDevice("bundle");
    await restoreFromBlocks(device.orbitdb, blocks, metadata);
    const db = await device.orbitdb.open(project.address);
    expect(await writersOf(db)).toContain(bob.identity.id);
  });

  test("without orbitdb and without the list, a bundle is refused instead of made without it", async () => {
    await expect(bundleDatabases([project])).rejects.toMatchObject({
      name: "AccessControllerNotArchivedError",
      database: project.address,
      accessController: String(project.access.address),
    });
  });

  test("a backup of this one database alone is refused: it cannot carry the list", async () => {
    await expect(extractDatabaseBlocks(project)).rejects.toMatchObject({
      name: "AccessControllerNotArchivedError",
    });
  });
});

describe("access controller blocks", () => {
  test("a block this node cannot read is an error, not a gap", async () => {
    const { accessControllerBlocks } =
      await import("../lib/access-controller-blocks.js");
    const missing = "/ipfs/zdpuAyvrN6sV9n1GqqVhaAZPjsb5n4WWRmUeovvzzW2SqYzWw";
    await expect(
      accessControllerBlocks(async () => undefined, missing),
    ).rejects.toMatchObject({
      name: "AccessControllerMissingError",
      accessController: missing,
    });
    await expect(
      accessControllerBlocks(
        async () => undefined,
        `/orbitdb/${missing.split("/").pop()}`,
      ),
    ).rejects.toMatchObject({ name: "AccessControllerMissingError" });
  });

  test("a controller of a kind this package does not know is not refused", async () => {
    const { accessControllerBlocks } =
      await import("../lib/access-controller-blocks.js");
    expect(
      await accessControllerBlocks(async () => undefined, "/custom/not-a-cid"),
    ).toEqual([]);
  });

  test("for /orbitdb/, the list's manifest and its own access controller", async () => {
    const { accessControllerBlocks } =
      await import("../lib/access-controller-blocks.js");
    const found = await accessControllerBlocks(
      (hash) => project.log.storage.get(hash),
      String(project.access.address),
    );
    expect(found.map((b) => b.source)).toEqual([
      "access_controller_manifest",
      "access_controller",
    ]);
  });
});
