/**
 * @fileoverview The archive controller without a UI (#212), in Node.
 *
 * Real OrbitDB and Helia, offline. The memory driver stands in for a store
 * that keeps bytes; the Aleph stub (test/helpers/aleph-stub.js) takes the
 * uploads and serves them back, and a fetch in front of it answers the API
 * calls the stub does not have: a STORE's status, the listing per account,
 * the credits, and FORGET. A device that has nothing is a fresh node with
 * empty storage, given the same key and signer, as a passkey gives them.
 */

import {
  jest,
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
} from "@jest/globals";
import { IPFSAccessController } from "@orbitdb/core";
import {
  createArchive,
  ARCHIVE_EVENTS,
  ARCHIVE_PROVIDERS,
} from "../lib/archive.js";
import { isEncrypted } from "../lib/backends/encryption.js";
import { createHeliaOrbitDB, cleanupOrbitDBDirectories } from "../lib/utils.js";
import { startAlephStub } from "./helpers/aleph-stub.js";
import { createEthSigner, randomPrivateKey } from "./helpers/eth-signer.js";

jest.setTimeout(240_000);

const OFFLINE = { useBootstrap: false, useDHT: false, autoDial: false };
const SECRET = "pinata-test-jwt-not-a-real-one";

/** The key a passkey would derive: AES-GCM, not extractable. */
const newKey = () =>
  globalThis.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

/** A chain's name at the store, from the database's address, as archived01's keys.js makes it. */
const refFor = async (address) => {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`chain:${address}`),
  );
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/** The host's storage: synchronous, as localStorage is. */
const hostStorage = () => {
  const map = new Map();
  return {
    map,
    get: (name) => map.get(name) ?? null,
    set: (name, value) => void map.set(name, value),
    remove: (name) => void map.delete(name),
  };
};

const nodes = [];
async function node(suffix) {
  const side = await createHeliaOrbitDB(`-archive-${suffix}`, OFFLINE);
  nodes.push(side);
  return side;
}

/** A database any identity may write, so a device that restored it can write on. */
const openNotes = (orbitdb, name) =>
  orbitdb.open(name, {
    type: "events",
    AccessController: IPFSAccessController({ write: ["*"] }),
  });

const headsOf = async (db) => (await db.log.heads()).map((e) => e.hash).sort();
const valuesOf = async (db) => (await db.all()).map((e) => e.value);

/** Every event of an archive, for the check that none carries a secret. */
const heard = [];
function listen(archive) {
  for (const type of ARCHIVE_EVENTS) {
    archive.on(type, (detail) => heard.push({ type, detail }));
  }
  return archive;
}

const nextEvent = (archive, type, accept = () => true) =>
  new Promise((resolve) => {
    const off = archive.on(type, (detail) => {
      if (!accept(detail)) return;
      off();
      resolve(detail);
    });
  });

afterAll(async () => {
  for (const side of nodes.reverse()) {
    await side?.orbitdb?.stop?.();
    await side?.helia?.stop?.();
  }
  await cleanupOrbitDBDirectories();
});

describe("what createArchive refuses", () => {
  const storage = hostStorage();
  const base = {
    app: { id: "t" },
    databases: [],
    storage,
    providers: ["memory"],
    unlock: async () => ({}),
  };

  test("an unknown store, a missing unlock, Aleph without a channel", () => {
    expect(() => createArchive({ ...base, providers: ["file"] })).toThrow(
      /Unknown store "file"/,
    );
    expect(() => createArchive({ ...base, unlock: undefined })).toThrow(
      /holds no keys/,
    );
    expect(() =>
      createArchive({
        ...base,
        unlock: async () => ({}),
        providers: ["aleph"],
      }),
    ).toThrow(/app\.channel/);
    expect(() =>
      createArchive({ ...base, unlock: async () => ({}), mode: "sometimes" }),
    ).toThrow(/mode/);
  });

  test("key bytes from unlock(), and a key that could be exported", async () => {
    const bytes = createArchive({
      ...base,
      unlock: async () => ({
        key: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      }),
    });
    await expect(bytes.unlock()).rejects.toThrow(/never key material/);
    expect(bytes.status().unlocked).toBe(false);

    const extractable = await globalThis.crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"],
    );
    const exportable = createArchive({
      ...base,
      unlock: async () => ({ key: extractable }),
    });
    await expect(exportable.unlock()).rejects.toThrow(/extractable/);
  });

  test("nothing before unlock", async () => {
    const locked = createArchive({
      ...base,
      unlock: async () => ({ key: await newKey() }),
    });
    await expect(locked.backupNow()).rejects.toThrow(
      /Unlock the archive first/,
    );
    await expect(locked.list()).rejects.toThrow(/Unlock the archive first/);
    expect(ARCHIVE_PROVIDERS).toEqual([
      "aleph",
      "pinata",
      "lighthouse",
      "memory",
    ]);
  });
});

describe("manual, against the memory driver", () => {
  const blobs = new Map();
  let key;
  let alice;
  let notes;
  let archive;
  let storage;
  let first;

  beforeAll(async () => {
    key = await newKey();
    alice = await node("alice");
    notes = await openNotes(alice.orbitdb, "archive-notes");
    for (const text of ["one", "two", "three"]) await notes.add(text);
    storage = hostStorage();
    archive = listen(
      createArchive({
        app: { id: "notes" },
        databases: () => [notes],
        orbitdb: alice.orbitdb,
        unlock: async () => ({ key, refFor }),
        providers: ["memory", "pinata"],
        storage,
        options: { memory: { store: blobs } },
      }),
    );
    await archive.unlock();
  });

  test("backupNow ships one increment, then only what is new, then nothing", async () => {
    first = await archive.backupNow();
    expect(first).toMatchObject({
      provider: "memory",
      sequence: 1,
      entries: 3,
      kept: true,
    });
    await notes.add("four");
    const second = await archive.backupNow();
    expect(second).toMatchObject({ sequence: 2, entries: 1 });
    expect(await archive.backupNow()).toBeNull();
    expect(archive.status()).toMatchObject({
      sequence: 2,
      pending: 0,
      running: false,
      busy: "",
    });
  });

  test("list shows what the store keeps, sealed", async () => {
    const items = await archive.list();
    expect(items.map((i) => i.id).sort()).toEqual([...blobs.keys()].sort());
    expect(items).toHaveLength(2);
    for (const bytes of blobs.values()) expect(isEncrypted(bytes)).toBe(true);
  });

  test("a device that has nothing gets the same address and the same heads, and numbers on", async () => {
    const empty = await node("empty");
    const restoredHere = [];
    const fresh = listen(
      createArchive({
        app: { id: "notes" },
        databases: () => restoredHere,
        orbitdb: empty.orbitdb,
        unlock: async () => ({ key, refFor }),
        providers: ["memory"],
        storage: hostStorage(),
        options: { memory: { store: blobs } },
      }),
    );
    await fresh.unlock();
    // Nothing is open here, so the chain is named by the address.
    const came = nextEvent(fresh, "restored");
    const restored = await fresh.restore(null, { address: notes.address });
    const db = restored.databases[0].database;
    expect(String(db.address)).toBe(String(notes.address));
    expect(await headsOf(db)).toEqual(await headsOf(notes));
    expect(await valuesOf(db)).toEqual(["one", "two", "three", "four"]);
    expect(restored).toMatchObject({
      provider: "memory",
      via: "memory",
      increments: 2,
      skipped: 0,
      sequence: 2,
    });
    const event = await came;
    // Every increment's heads, the older one's included (a join is a merge,
    // and a stale head costs nothing): two increments, two heads joined.
    expect(event.databases).toEqual([
      { address: String(notes.address), joined: 2, heads: 2 },
    ]);
    expect(event).not.toHaveProperty("databases.0.database");

    // What came back is not shipped again; what is written here goes on as 3.
    restoredHere.push(db);
    expect(await fresh.backupNow()).toBeNull();
    await db.add("five, on the new device");
    expect(await fresh.backupNow()).toMatchObject({ sequence: 3, entries: 1 });

    // Restored again into the open, watched database: nothing ships after it.
    const again = await fresh.restore(null, { address: notes.address });
    expect(again).toMatchObject({ increments: 3, sequence: 3 });
    expect(await fresh.backupNow()).toBeNull();
  });

  test("a chosen backup restores what was there up to it", async () => {
    const elsewhere = await node("upto");
    const back = createArchive({
      app: { id: "notes" },
      databases: () => [],
      orbitdb: elsewhere.orbitdb,
      unlock: async () => ({ key, refFor }),
      providers: ["memory"],
      storage: hostStorage(),
      options: { memory: { store: blobs } },
    });
    await back.unlock();
    const restored = await back.restore(first.id, { address: notes.address });
    expect(restored.sequence).toBe(1);
    expect(await valuesOf(restored.databases[0].database)).toEqual([
      "one",
      "two",
      "three",
    ]);
    await expect(
      back.restore("not-there", { address: notes.address }),
    ).rejects.toThrow(/not among/);
  });

  test("another key reads nothing: the increments are skipped, not opened", async () => {
    const stranger = createArchive({
      app: { id: "notes" },
      databases: () => [],
      orbitdb: alice.orbitdb,
      unlock: async () => ({ key: await newKey(), refFor }),
      providers: ["memory"],
      storage: hostStorage(),
      options: { memory: { store: blobs } },
    });
    await stranger.unlock();
    await expect(
      stranger.restore(null, { address: notes.address }),
    ).rejects.toThrow(/nothing this archive can restore/);
  });

  test("nothing goes through storage unsealed: the state, the choice, a service's key", async () => {
    expect(await archive.hasSecret("pinata")).toBe(false);
    await archive.setSecret("pinata", SECRET);
    expect(await archive.hasSecret("pinata")).toBe(true);
    await archive.choose("pinata");
    await archive.choose("memory");

    const values = [...storage.map.values()];
    expect(values.length).toBeGreaterThanOrEqual(3);
    for (const value of values) {
      expect(value).toMatch(/^sealed:v1:/);
      expect(value).not.toContain(SECRET);
      expect(value).not.toContain(String(notes.address));
      expect(value).not.toContain("pinata");
    }
    // The names say which app and which store, never what is in them.
    for (const name of storage.map.keys())
      expect(name).toMatch(/^notes:archive:/);

    // Read with another key, the sealed values are absent, not garbage.
    const other = createArchive({
      app: { id: "notes" },
      databases: () => [notes],
      orbitdb: alice.orbitdb,
      unlock: async () => ({ key: await newKey(), refFor }),
      providers: ["memory", "pinata"],
      storage,
    });
    await other.unlock();
    expect(await other.hasSecret("pinata")).toBe(false);
  });

  test("delete removes what the store keeps of the chain, and the next increment carries everything", async () => {
    const before = blobs.size;
    const result = await archive.forget();
    expect(result).toEqual({ forgotten: before, refused: 0, pending: 0 });
    expect(blobs.size).toBe(0);
    expect(await archive.backupNow()).toMatchObject({
      sequence: 1,
      entries: 4,
    });
  });
});

describe("live, against the memory driver", () => {
  test("ships soon after a write, increment after increment, and stops", async () => {
    const side = await node("live");
    const db = await openNotes(side.orbitdb, "archive-live");
    await db.add("before the start");
    const blobs = new Map();
    const archive = listen(
      createArchive({
        app: { id: "live" },
        databases: () => [db],
        orbitdb: side.orbitdb,
        unlock: async () => ({ key: await newKey() }),
        providers: ["memory"],
        storage: hostStorage(),
        mode: "live",
        settle: 20,
        every: 0,
        options: { memory: { store: blobs } },
      }),
    );
    await archive.unlock();
    await expect(
      createArchive({
        app: { id: "m" },
        databases: [],
        unlock: async () => ({}),
        storage: hostStorage(),
        providers: ["memory"],
      }).start(),
    ).rejects.toThrow(/start\(\) is for mode 'live'/);

    const firstOut = nextEvent(archive, "shipped");
    await archive.start();
    expect(archive.status().running).toBe(true);
    expect(await firstOut).toMatchObject({ sequence: 1, entries: 1 });

    const secondOut = nextEvent(archive, "shipped");
    await db.add("after the start");
    expect(await secondOut).toMatchObject({ sequence: 2, entries: 1 });
    expect(blobs.size).toBe(2);

    await archive.stop();
    expect(archive.status().running).toBe(false);
    await db.add("after the stop");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(blobs.size).toBe(2);
    await archive.lock();
    expect(archive.status().unlocked).toBe(false);
  });
});

describe("Aleph: owner and payer, the STORE confirmed, credits, delete", () => {
  let stub;
  let signer;
  let ownerAddress;
  let side;
  let db;
  let key;
  /** What the API answers about a message, by item hash; processed when unset. */
  const statusOf = new Map();
  let nextStatus = "processed";
  let pendingUploads = false;
  const forgotten = new Set();
  /** STOREs Aleph refused: it lists none of them. */
  const refused = new Set();
  const asked = [];
  let expectedRef;

  /** The API calls the stub does not serve, answered here; the rest goes through. */
  const apiFetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const json = (body, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    asked.push(`${init.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/v0/messages.json") {
      const owner = url.searchParams.get("owners").toLowerCase();
      const channel = url.searchParams.get("channels");
      const messages = stub.stores
        .filter(
          (s) =>
            s.owner.toLowerCase() === owner &&
            (!channel || s.channel === channel),
        )
        .filter((s) => !forgotten.has(s.itemHash) && !refused.has(s.itemHash))
        .map((s, i) => ({
          item_hash: s.itemHash,
          sender: s.sender,
          channel: s.channel,
          content: {
            item_hash: s.cid,
            address: s.owner,
            time: 1_800_000_000 + i,
            ref: expectedRef,
          },
        }));
      return json({ messages, pagination_total: messages.length });
    }
    if (url.pathname.startsWith("/api/v0/messages/")) {
      const hash = decodeURIComponent(
        url.pathname.slice("/api/v0/messages/".length),
      );
      const status = statusOf.get(hash) ?? nextStatus;
      if (status === "rejected") refused.add(hash);
      return json({ status });
    }
    if (url.pathname === "/api/v0/messages" && init.method === "POST") {
      const { message } = JSON.parse(init.body);
      const content = JSON.parse(message.item_content);
      for (const hash of content.hashes) forgotten.add(hash);
      return json({ message_status: "processed" });
    }
    if (/^\/api\/v0\/addresses\/[^/]+\/balance$/.test(url.pathname)) {
      return json({ credit_balance: 480 });
    }
    if (/^\/api\/v0\/addresses\/[^/]+\/credit_history$/.test(url.pathname)) {
      const now = Date.parse("2026-12-01T12:00:00Z");
      const row = (hoursAgo) => ({
        payment_method: "credit_expense",
        amount: -0.5,
        expense_size_mib: 1,
        message_timestamp: new Date(now - hoursAgo * 3_600_000).toISOString(),
      });
      return json({ credit_history: [row(0), row(1), row(2)] });
    }
    const answer = await fetch(input, init);
    if (
      pendingUploads &&
      url.pathname === "/api/v0/ipfs/add_file" &&
      answer.status === 200
    ) {
      // Aleph has taken the file but not decided on the STORE yet.
      return new Response(await answer.text(), {
        status: 202,
        headers: answer.headers,
      });
    }
    return answer;
  };

  const options = () => ({
    aleph: {
      apiHost: stub.url,
      ingestUrl: null,
      gateways: [stub.gatewayUrl],
      fetch: apiFetch,
      confirm: { timeout: 2_000, interval: 1, sleep: async () => {} },
    },
  });

  beforeAll(async () => {
    stub = await startAlephStub();
    const eth = createEthSigner(randomPrivateKey());
    signer = {
      address: eth.address,
      sign: (text) => eth.sign(eth.address, text),
    };
    ownerAddress = createEthSigner(randomPrivateKey()).address;
    key = await newKey();
    side = await node("aleph");
    db = await openNotes(side.orbitdb, "archive-aleph");
    expectedRef = await refFor(String(db.address));
    await db.add("kept on Aleph");
  });

  afterAll(async () => {
    await stub?.stop();
  });

  const alephArchive = (
    storage,
    orbitdb = side.orbitdb,
    databases = () => [db],
  ) =>
    listen(
      createArchive({
        app: { id: "pad", channel: "LE-SPACE-TEST" },
        databases,
        orbitdb,
        unlock: async () => ({ key, refFor, signer }),
        providers: ["aleph", "memory"],
        storage,
        options: options(),
      }),
    );

  test("a STORE the network refuses fails the backup, once, and the next ships it all", async () => {
    const archive = alephArchive(hostStorage());
    await archive.unlock();
    await archive.setOwner(ownerAddress);
    pendingUploads = true;
    nextStatus = "rejected";
    const errors = [];
    archive.on("error", (e) => errors.push(e));
    await expect(archive.backupNow()).rejects.toThrow(
      /refused to keep increment 1/,
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ operation: "backup" });
    expect(archive.status()).toMatchObject({
      sequence: 0,
      lastError: expect.stringMatching(/refused/),
    });

    nextStatus = "processed";
    const shipped = await archive.backupNow();
    expect(shipped).toMatchObject({
      provider: "aleph",
      sequence: 1,
      entries: 1,
      kept: true,
      status: "processed",
    });
    // The owner's STORE, sent by the signer: the owner is billed.
    const last = stub.stores.at(-1);
    expect(last.owner).toBe(ownerAddress);
    expect(last.sender).toBe(signer.address);
    expect(last.channel).toBe("LE-SPACE-TEST");
    expect(
      asked.filter((a) => a.startsWith("GET /api/v0/messages/")).length,
    ).toBeGreaterThanOrEqual(2);
    pendingUploads = false;
  });

  test("credits: the balance and how long it lasts, from the credit history", async () => {
    const archive = alephArchive(hostStorage());
    await archive.unlock();
    await archive.setOwner(ownerAddress);
    const credits = await archive.credits();
    expect(credits).toMatchObject({
      address: ownerAddress,
      credits: 480,
      hourly: 0.5,
      mib: 1,
      days: 40,
    });
    expect(archive.status().credits).toMatchObject({ days: 40 });
  });

  test("an empty device lists the owner's STOREs and restores them", async () => {
    const empty = await node("aleph-empty");
    const here = [];
    const archive = alephArchive(hostStorage(), empty.orbitdb, () => here);
    await archive.unlock();
    await archive.setOwner(ownerAddress);
    const items = await archive.list({ address: db.address });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: expect.stringMatching(/^Qm/),
      itemHash: expect.any(String),
    });
    const restored = await archive.restore(items[0], { address: db.address });
    expect(restored).toMatchObject({
      provider: "aleph",
      via: "https",
      increments: 1,
    });
    expect(await headsOf(restored.databases[0].database)).toEqual(
      await headsOf(db),
    );
  });

  test("delete sends a FORGET for the chain's STOREs and starts the chain over", async () => {
    const storage = hostStorage();
    const archive = alephArchive(storage);
    await archive.unlock();
    await archive.setOwner(ownerAddress);
    const result = await archive.forget();
    expect(result).toEqual({ forgotten: 1, refused: 0, pending: 0 });
    expect(await archive.list()).toEqual([]);
    expect(await archive.backupNow()).toMatchObject({
      sequence: 1,
      entries: 1,
    });
  });
});

describe("events without secrets", () => {
  test("no event carries a key, a secret, a signer or a database", () => {
    expect(heard.length).toBeGreaterThan(10);
    expect(new Set(heard.map((h) => h.type))).toEqual(new Set(ARCHIVE_EVENTS));
    const walk = (value, path) => {
      if (value === null || typeof value !== "object") {
        expect(typeof value).not.toBe("function");
        if (typeof value === "string") expect(value).not.toContain(SECRET);
        return;
      }
      expect(ArrayBuffer.isView(value) || value instanceof ArrayBuffer).toBe(
        false,
      );
      expect(value?.constructor?.name).not.toBe("CryptoKey");
      expect(value).not.toHaveProperty("log");
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    };
    for (const { type, detail } of heard) walk(detail, type);
  });
});
