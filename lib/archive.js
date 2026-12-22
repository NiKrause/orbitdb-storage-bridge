/**
 * @fileoverview An archive controller without a UI (#212).
 *
 * The steps a backup panel needs, once, for any application: unlock, build the
 * store's driver, back up (on a button press or as things change), list what
 * the store keeps, restore it on a device that has nothing, read the credits,
 * delete. Lifted out of Le-Space/simple-todo's `archived01`
 * (`apps/archived01/src/lib/archive/archive.js`), without its database store,
 * its key derivation, its translations or its way of remembering the choice:
 * those are the host's, handed in.
 *
 * ```js
 * import { createArchive } from "@le-space/orbitdb-storage-bridge/archive";
 *
 * const archive = createArchive({
 *   app: { id: "pad", channel: "LE-SPACE-PAD" },
 *   databases: () => [db],                 // what to archive, asked on every run
 *   orbitdb,
 *   unlock: async () => ({ seal, unseal, refFor, signer }),
 *   providers: ["aleph", "pinata"],
 *   storage: { get, set, remove },         // the host's storage; everything sealed
 *   mode: "manual",                        // or "live"
 * });
 * await archive.unlock();
 * await archive.backupNow();
 * const items = await archive.list();
 * await archive.restore(items[0]);
 * ```
 *
 * ## The package still holds no keys
 *
 * `unlock()` is the host's and answers with functions: `seal(plaintext)` →
 * `{ ciphertext, iv }` and `unseal(ciphertext, iv)` → plaintext (the shape
 * `withEncryption` takes), or a non-extractable AES-GCM `key` instead of the
 * two; `refFor(address)` names a database's chain at the store; `signer`
 * (`{ address, sign(text) }`, `personal_sign`) signs Aleph's STOREs and
 * FORGETs. Bytes are refused: the controller never sees a PRF output or a
 * private key, and a key it could export is refused too. Every increment is
 * sealed before it leaves the device, and everything that goes through the
 * host's `storage` — the choice of store, the chain's state, a service's API
 * key — is sealed with the same `seal`.
 *
 * ## Two modes, one chain
 *
 * Both ship increments (`live-backup.js`): `live` as archived01 runs, a few
 * seconds after a write and at least every half minute while something is
 * pending; `manual` one increment when `backupNow()` is called. The chain's
 * state survives a restart in `storage`; on a device that has none, the
 * store's newest increment says where the numbering stands, so nothing goes
 * out twice.
 *
 * ## Events without secrets
 *
 * `on(type, listener)` for `state` (a status snapshot), `shipped`, `restored`
 * (with the way it came back), `error` and `credits`. None carries a key, a
 * secret, a signer or a database instance.
 *
 * @requires ./live-backup.js - the increments
 * @requires ./backends/encryption.js - sealing every driver
 * @requires ./backends/choose.js - the drivers, loaded late: a page that
 *   archives to Pinata ships no Aleph code
 * @requires ./backends/aleph-pin.js - Aleph's STORE, its status, the listing
 *   per account and FORGET, loaded late and only for Aleph
 */

import { CID } from "multiformats/cid";
import { base64 } from "multiformats/bases/base64";
import { withEncryption } from "./backends/encryption.js";
import {
  createLiveBackup,
  readIncrement,
  mergeIncrements,
  joinIncrements,
  LIVE_BACKUP_STATE_VERSION,
} from "./live-backup.js";

/** How the controller ships: on a button press, or as things change. */
export const ARCHIVE_MODES = Object.freeze(["manual", "live"]);

/** The stores built in; a host may add its own (`{ kind, create }`). */
export const ARCHIVE_PROVIDERS = Object.freeze([
  "aleph",
  "pinata",
  "lighthouse",
  "memory",
]);

/** What `on()` can listen for. */
export const ARCHIVE_EVENTS = Object.freeze([
  "state",
  "shipped",
  "restored",
  "error",
  "credits",
]);

/** Live mode: ms after the last write before an increment goes out. */
export const SETTLE_MS = 3_000;

/** Live mode: ms between flushes, at most, while something is pending. */
export const EVERY_MS = 30_000;

/**
 * Credits a MiB costs a day, for an estimate before Aleph's history has a
 * whole hour: measured 2026-10-03 (archived01), 107.8 credits kept 2 MiB for a day.
 */
export const CREDITS_PER_MIB_DAY = 54;

/** Aleph's public API; any address's balance is readable without a key. */
export const DEFAULT_ALEPH_API = "https://api2.aleph.im";

/** The stores that need a secret of the person's own. */
const NEEDS_SECRET = Object.freeze(["pinata", "lighthouse"]);

/** How a sealed value in the host's storage starts. */
const SEALED = "sealed:v1:";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toBase64 = (bytes) => base64.baseEncode(bytes);
const fromBase64 = (text) => base64.baseDecode(text);

/** Details are plain data; a copy keeps a listener from reaching back in. */
const copy = (value) => JSON.parse(JSON.stringify(value));

const message = (error) =>
  error instanceof Error ? error.message : String(error);

/** Bytes that could be a key: refused from `unlock()`, which hands over functions. */
const isKeyMaterial = (value) =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/**
 * `seal` and `unseal` from what `unlock()` answered.
 *
 * @param {any} answer
 * @returns {{ seal: Function, unseal: Function }}
 */
function sealingFrom(answer) {
  if (!answer || typeof answer !== "object") {
    throw new Error(
      "unlock() answers with { seal, unseal } or { key }, and may add refFor and signer",
    );
  }
  for (const [name, value] of Object.entries(answer)) {
    if (isKeyMaterial(value)) {
      throw new Error(
        `unlock() handed over bytes as \`${name}\`: the archive takes functions or a non-extractable key, never key material`,
      );
    }
  }
  if (
    typeof answer.seal === "function" &&
    typeof answer.unseal === "function"
  ) {
    return { seal: answer.seal, unseal: answer.unseal };
  }
  const key = answer.key;
  if (key?.type === "secret" && key.algorithm?.name === "AES-GCM") {
    if (key.extractable) {
      throw new Error(
        "unlock() handed over an extractable key: import it non-extractable",
      );
    }
    const subtle = globalThis.crypto.subtle;
    return {
      seal: async (plaintext) => {
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
        const sealedBytes = await subtle.encrypt(
          { name: "AES-GCM", iv },
          key,
          plaintext,
        );
        return { ciphertext: new Uint8Array(sealedBytes), iv };
      },
      unseal: async (ciphertext, iv) =>
        new Uint8Array(
          await subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext),
        ),
    };
  }
  throw new Error(
    "unlock() answers with seal and unseal functions, or a non-extractable AES-GCM `key`",
  );
}

/**
 * The host's storage with every value sealed: JSON in, `sealed:v1:<iv>.<ciphertext>`
 * out. A value that is not sealed, or sealed with another key, reads as absent.
 */
function sealedStorage(storage, sealing) {
  return {
    async get(name) {
      const text = await storage.get(name);
      if (typeof text !== "string" || !text.startsWith(SEALED)) return null;
      const [iv, ciphertext] = text.slice(SEALED.length).split(".");
      try {
        const plain = await sealing.unseal(
          fromBase64(ciphertext),
          fromBase64(iv),
        );
        return JSON.parse(decoder.decode(plain));
      } catch {
        return null;
      }
    },
    async set(name, value) {
      const { ciphertext, iv } = await sealing.seal(
        encoder.encode(JSON.stringify(value)),
      );
      await storage.set(
        name,
        `${SEALED}${toBase64(iv)}.${toBase64(ciphertext)}`,
      );
    },
    remove: async (name) => {
      await storage.remove(name);
    },
  };
}

/**
 * Create an archive controller.
 *
 * @param {object} params
 * @param {{ id: string, channel?: string }} params.app - `id` names the blobs
 *   and the storage entries; `channel` is Aleph's, where every STORE goes
 * @param {(() => any) | object[] | Record<string, object>} params.databases -
 *   the open OrbitDB databases to archive, as a list or by name; a function is
 *   asked on every run, so the set follows what the host has open
 * @param {any} [params.orbitdb] - the node they are open in: where a restore
 *   puts the blocks, and where a write list kept in a database of its own is found
 * @param {(address: string) => Promise<any>} [params.open] - opens a database
 *   a restore brings back that is not open yet, with the host's options; by
 *   default `orbitdb.open(address)`
 * @param {() => Promise<{ seal?: Function, unseal?: Function, key?: CryptoKey,
 *   refFor?: (address: string) => Promise<string> | string,
 *   signer?: { address: string, sign: (text: string) => Promise<string> } }>} params.unlock
 * @param {Array<string | { kind: string, secret?: boolean, transport?: string,
 *   create: (context: object) => Promise<any> | any }>} [params.providers] -
 *   the stores offered, the first the default; built in: {@link ARCHIVE_PROVIDERS}
 * @param {{ get: (name: string) => any, set: (name: string, value: string) => any,
 *   remove: (name: string) => any }} params.storage - may answer synchronously
 *   (`localStorage`) or with promises
 * @param {"manual" | "live"} [params.mode="manual"]
 * @param {string | null} [params.owner] - Aleph: the account that pays when it
 *   is not the signer itself; it grants the signer STORE first (#145)
 * @param {Record<string, object>} [params.options] - per store, for its driver:
 *   `aleph: { apiHost, gateways, fetch, confirm: { timeout, interval, sleep } }`,
 *   `memory: { store }`, `pinata: { … }`, `lighthouse: { … }`
 * @param {number} [params.settle] - live mode: ms after the last write
 * @param {number} [params.every] - live mode: ms between flushes while something is pending
 * @returns {Archive}
 */
export function createArchive({
  app,
  databases,
  orbitdb,
  open,
  unlock,
  providers = ["aleph"],
  storage,
  mode = "manual",
  owner = null,
  options: providerOptions = {},
  settle = SETTLE_MS,
  every = EVERY_MS,
} = {}) {
  if (!app || typeof app.id !== "string" || !/^[\w.-]+$/.test(app.id)) {
    throw new Error(
      "createArchive needs `app.id`: letters, digits, '.', '_' or '-'",
    );
  }
  if (databases === undefined) {
    throw new Error("createArchive needs `databases`");
  }
  if (typeof unlock !== "function") {
    throw new Error("createArchive needs `unlock`: the package holds no keys");
  }
  if (
    !storage ||
    !["get", "set", "remove"].every(
      (name) => typeof storage[name] === "function",
    )
  ) {
    throw new Error("createArchive needs `storage` with get, set and remove");
  }
  if (!ARCHIVE_MODES.includes(mode)) {
    throw new Error(`mode is one of ${ARCHIVE_MODES.join(", ")}`);
  }
  if (open !== undefined && typeof open !== "function") {
    throw new Error("open, when given, is a function");
  }

  /** @type {Map<string, { kind: string, secret: boolean, transport: string, create?: Function }>} */
  const offered = new Map();
  for (const entry of providers) {
    if (typeof entry === "string") {
      if (!ARCHIVE_PROVIDERS.includes(entry)) {
        throw new Error(
          `Unknown store "${entry}": one of ${ARCHIVE_PROVIDERS.join(", ")}, or { kind, create }`,
        );
      }
      offered.set(entry, {
        kind: entry,
        secret: NEEDS_SECRET.includes(entry),
        transport: entry === "memory" ? "memory" : "https",
      });
    } else if (
      entry &&
      typeof entry.kind === "string" &&
      typeof entry.create === "function"
    ) {
      offered.set(entry.kind, {
        kind: entry.kind,
        secret: entry.secret === true,
        transport: entry.transport ?? "unknown",
        create: entry.create,
      });
    } else {
      throw new Error("A store is a name, or { kind, create }");
    }
  }
  if (offered.size === 0) {
    throw new Error("createArchive needs at least one store in `providers`");
  }
  const builtInAleph = offered.has("aleph") && !offered.get("aleph").create;
  if (builtInAleph && (typeof app.channel !== "string" || !app.channel)) {
    throw new Error(
      "Aleph needs `app.channel`: every STORE names it, and the listing finds the archive by it",
    );
  }

  const names = {
    settings: `${app.id}:archive:settings`,
    secret: (kind) => `${app.id}:archive:secret:${kind}`,
    state: (kind, payer, ref) =>
      `${app.id}:archive:state:${kind}:${payer ?? "-"}:${ref ?? "-"}`,
  };

  /** @type {{ seal: Function, unseal: Function } | null} */
  let sealing = null;
  /** @type {ReturnType<typeof sealedStorage> | null} */
  let sealed = null;
  /** @type {{ refFor?: Function, signer?: { address: string, sign: Function } } | null} */
  let unlocked = null;
  let settings = { provider: offered.keys().next().value, owner };
  /** @type {{ live: any, key: string, kind: string, ref: string|null, backend: any, addresses: Set<string> } | null} */
  let watcher = null;
  let running = false;
  let busy = "";
  let lastShipped = null;
  let lastError = null;
  let lastRestored = null;
  let credits = null;
  let listed = null;
  /** Errors already reported, so one that is reported and thrown is not reported twice. */
  const reported = new WeakSet();

  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map(ARCHIVE_EVENTS.map((type) => [type, new Set()]));
  const emit = (type, detail) => {
    for (const listener of listeners.get(type)) {
      try {
        listener(detail);
      } catch {
        // A listener that throws is the host's to fix; the others still hear.
      }
    }
  };

  const status = () => {
    const live = watcher?.live.status();
    return {
      app: app.id,
      mode,
      unlocked: Boolean(sealing),
      provider: settings.provider,
      providers: [...offered.keys()],
      owner: settings.owner ?? null,
      address: unlocked?.signer?.address ?? null,
      running,
      busy,
      sequence: live?.sequence ?? 0,
      pending: live?.pending ?? 0,
      unconfirmed: live?.unconfirmed ?? 0,
      failures: live?.failures ?? 0,
      lastShipped: lastShipped ? { ...lastShipped } : null,
      lastError,
      restored: lastRestored ? copy(lastRestored) : null,
      credits: credits ? { ...credits } : null,
      items: listed ? listed.length : null,
    };
  };
  const emitState = () => emit("state", status());

  const report = (operation, error) => {
    if (error && typeof error === "object") {
      if (reported.has(error)) return;
      reported.add(error);
    }
    lastError = message(error);
    emit("error", {
      operation,
      name: error?.name ?? "Error",
      message: message(error),
    });
    emitState();
  };

  /** One operation shown as `busy`; an error is reported, then thrown. */
  const run = async (label, operation, fn) => {
    const before = busy;
    busy = label;
    emitState();
    try {
      return await fn();
    } catch (error) {
      report(operation, error);
      throw error;
    } finally {
      busy = before;
      emitState();
    }
  };

  const requireUnlocked = () => {
    if (!sealing) throw new Error("Unlock the archive first");
  };

  const payer = () => settings.owner ?? unlocked?.signer?.address ?? null;
  const alephOptions = () => providerOptions.aleph ?? {};
  const alephFetch = () => alephOptions().fetch ?? globalThis.fetch;
  const alephApi = () =>
    String(alephOptions().apiHost ?? DEFAULT_ALEPH_API).replace(/\/+$/, "");
  const isBuiltInAleph = (kind) => kind === "aleph" && builtInAleph;

  const requireSigner = () => {
    const signer = unlocked?.signer;
    if (
      !signer ||
      typeof signer.address !== "string" ||
      typeof signer.sign !== "function"
    ) {
      throw new Error(
        "Aleph needs a signer from unlock(): { address, sign(text) }",
      );
    }
    return signer;
  };

  const readSecret = async (kind) => {
    const value = await sealed.get(names.secret(kind));
    if (typeof value !== "string" || !value) {
      throw new Error(`No key is stored for ${kind}: setSecret first`);
    }
    return value;
  };

  /** The driver for a store, sealed. Built through `backends/choose`, which loads only the one asked for. */
  async function buildBackend(kind, ref) {
    const provider = offered.get(kind);
    const opts = providerOptions[kind] ?? {};
    let inner;
    if (provider.create) {
      inner = await provider.create({
        ...(provider.secret ? { secret: await readSecret(kind) } : {}),
        signer: unlocked.signer ?? null,
        owner: settings.owner ?? null,
        channel: app.channel ?? null,
        ref,
        options: opts,
      });
    } else {
      const { createBackendFromChoice } = await import("./backends/choose.js");
      if (kind === "aleph") {
        const signer = requireSigner();
        const { createAlephPin } = await import("./backends/aleph-pin.js");
        const { confirm: _confirm, ...driver } = opts;
        inner = await createBackendFromChoice({
          kind,
          options: {
            ...driver,
            pin: createAlephPin({
              sender: signer.address,
              // With an owner the STORE is the owner's: Aleph checks its grant
              // to the signer and books the cost to it.
              ...(settings.owner ? { owner: settings.owner } : {}),
              sign: (_address, text) => signer.sign(text),
              channel: app.channel,
              // This chain, told apart from the account's others.
              ...(ref ? { ref } : {}),
              ...(opts.apiHost ? { apiHost: opts.apiHost } : {}),
              ...(opts.fetch ? { fetch: opts.fetch } : {}),
            }),
          },
        });
      } else if (kind === "pinata") {
        inner = await createBackendFromChoice({
          kind,
          jwt: await readSecret(kind),
          options: opts,
        });
      } else if (kind === "lighthouse") {
        inner = await createBackendFromChoice({
          kind,
          apiKey: await readSecret(kind),
          // The person's own key, pasted into their own page.
          keyOwnership: "user",
          options: opts,
        });
      } else {
        inner = await createBackendFromChoice({ kind, options: opts });
      }
    }
    return withEncryption(inner, {
      encrypt: sealing.seal,
      decrypt: sealing.unseal,
    });
  }

  /** The databases the host names now, as `[collection, database]`. */
  async function currentDatabases() {
    const value =
      typeof databases === "function" ? await databases() : databases;
    const list = Array.isArray(value)
      ? value.map((database) => [undefined, database])
      : Object.entries(value ?? {});
    return list.filter(([, database]) => database?.address);
  }

  /** Which chain: a database's (by its address, or the first named), or the account's whole channel. */
  async function chainFor({ address, scope } = {}) {
    requireUnlocked();
    const kind = settings.provider;
    let ref = null;
    if (scope !== "account" && typeof unlocked.refFor === "function") {
      const named = address ?? (await currentDatabases())[0]?.[1]?.address;
      if (named) ref = String(await unlocked.refFor(String(named)));
    }
    return {
      kind,
      ref,
      key: names.state(kind, isBuiltInAleph(kind) ? payer() : null, ref),
    };
  }

  const namePrefix = (ref) => `${app.id}-${ref ? `${ref}-` : ""}`;

  /** What the store keeps of a chain, newest first where the store says when. */
  async function listItems(kind, ref, backend) {
    if (isBuiltInAleph(kind)) {
      const { listAlephStores } = await import("./backends/aleph-pin.js");
      const account = payer();
      if (!account) {
        throw new Error(
          "Aleph lists by account: unlock with a signer, or set an owner",
        );
      }
      const stores = [];
      for (let page = 1; ; page++) {
        const answer = await listAlephStores({
          owner: account,
          channel: app.channel,
          ...(ref ? { ref } : {}),
          pagination: 100,
          page,
          apiHost: alephApi(),
          fetch: alephFetch(),
        });
        stores.push(...answer.stores);
        if (answer.stores.length < 100) break;
        if (answer.total != null && stores.length >= answer.total) break;
      }
      return stores.map((s) => ({
        id: s.cid,
        time: s.time * 1000,
        itemHash: s.itemHash,
        ...(typeof s.size === "number" ? { size: s.size } : {}),
      }));
    }
    if (typeof backend.list !== "function") return [];
    const prefix = namePrefix(ref);
    return (await backend.list())
      .filter((h) => !h.name || String(h.name).startsWith(prefix))
      .map((h) => ({
        id: String(h.id ?? h.cid),
        ...(h.name ? { name: String(h.name) } : {}),
        ...(typeof h.size === "number" ? { size: h.size } : {}),
        ...(typeof h.time === "number" ? { time: h.time } : {}),
      }))
      .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  }

  /**
   * Where the numbering stands at the store, for a device that has no state:
   * the newest increment's sequence and heads. Null when the store holds
   * nothing or cannot be asked, and the chain starts at 1.
   */
  async function stateFromStore(kind, ref, backend) {
    try {
      const items = await listItems(kind, ref, backend);
      if (items.length === 0) return null;
      // A store that says when knows the newest; one that does not is read whole.
      const candidates = items.every((item) => typeof item.time === "number")
        ? [items[0]]
        : items;
      let newest = null;
      for (const item of candidates) {
        const increment = await readIncrement(
          await backend.getBlob(item.id),
        ).catch(() => null);
        if (
          increment &&
          (!newest ||
            increment.manifest.sequence > newest.increment.manifest.sequence)
        ) {
          newest = { item, increment };
        }
      }
      if (!newest) return null;
      const { manifest } = newest.increment;
      return {
        v: LIVE_BACKUP_STATE_VERSION,
        sequence: manifest.sequence,
        base: manifest.base ?? null,
        previous: newest.item.id,
        databases: Object.fromEntries(
          (manifest.metadata?.databases ?? []).map((d) => [
            String(d.address),
            { heads: d.heads ?? [] },
          ]),
        ),
      };
    } catch {
      return null;
    }
  }

  /** Aleph answers "pending" first and may refuse later: an increment counts once its STORE is processed. */
  async function confirmStore(kept) {
    if (kept?.status !== "pending" || !kept.itemHash) return kept;
    const { waitForMessage } = await import("./backends/aleph-pin.js");
    const confirm = alephOptions().confirm ?? {};
    const final = await waitForMessage(kept.itemHash, {
      apiHost: alephApi(),
      fetch: alephFetch(),
      timeout: confirm.timeout ?? 60_000,
      interval: confirm.interval ?? 2_000,
      ...(confirm.sleep ? { sleep: confirm.sleep } : {}),
    });
    return { ...kept, ...final, retained: final.status === "processed" };
  }

  async function dropWatcher() {
    if (!watcher) return;
    const { live } = watcher;
    watcher = null;
    await live.close().catch(() => {});
  }

  /** The watcher for the chain the host's databases belong to now, built or followed. */
  async function ensureWatcher() {
    requireUnlocked();
    const dbs = await currentDatabases();
    if (dbs.length === 0) {
      throw new Error("databases names no open database to archive");
    }
    const chain = await chainFor({ address: String(dbs[0][1].address) });
    if (watcher && watcher.key !== chain.key) await dropWatcher();
    if (!watcher) {
      const { kind, ref, key } = chain;
      const backend = await buildBackend(kind, ref);
      const live = createLiveBackup({
        databases: [],
        backend,
        // Taken along when a database's write list is a database of its own (#214).
        ...(orbitdb ? { orbitdb } : {}),
        ...(mode === "live" ? { after: 1, settle, every } : {}),
        state: {
          load: async () =>
            (await sealed.get(key)) ??
            (await stateFromStore(kind, ref, backend)),
          save: (state) => sealed.set(key, state),
        },
        // Opaque: the store sees the chain's name and a sequence number, not
        // the database or the time.
        name: (sequence, at) =>
          `${namePrefix(ref)}${String(sequence).padStart(6, "0")}-${at
            .getTime()
            .toString(36)
            .slice(-4)}.car`,
        ...(isBuiltInAleph(kind) ? { confirm: confirmStore } : {}),
        onShipped: (shipped) => {
          lastShipped = {
            provider: kind,
            sequence: shipped.sequence,
            at: shipped.at.toISOString(),
            bytes: shipped.bytes,
            entries: shipped.entries,
            id: String(shipped.handle?.id ?? ""),
            kept: shipped.kept
              ? shipped.kept.retained !== false
              : shipped.handle?.retained !== false,
            ...(shipped.kept?.status ? { status: shipped.kept.status } : {}),
          };
          lastError = null;
          emit("shipped", { ...lastShipped });
          emitState();
          if (isBuiltInAleph(kind)) {
            void refreshCredits({ shippedBytes: shipped.bytes });
          }
        },
        onError: (error) => report("backup", error),
      });
      watcher = { live, key, kind, ref, backend, addresses: new Set() };
    }
    // The set the host names now: what is new is watched, what is gone let go.
    const now = new Set(dbs.map(([, database]) => String(database.address)));
    for (const [collection, database] of dbs) {
      const address = String(database.address);
      if (watcher.addresses.has(address)) continue;
      watcher.live.watch(database, collection);
      watcher.addresses.add(address);
    }
    for (const address of [...watcher.addresses]) {
      if (now.has(address)) continue;
      watcher.live.unwatch(address);
      watcher.addresses.delete(address);
    }
    return watcher;
  }

  async function restartWatcher() {
    const wasRunning = running;
    await archive.stop();
    await dropWatcher();
    if (wasRunning) await archive.start();
  }

  /** archived01's reading of Aleph's credit history: the balance and how long it lasts. */
  async function refreshCredits({ shippedBytes = 0 } = {}) {
    const account = payer();
    if (!isBuiltInAleph(settings.provider) || !account) return null;
    try {
      const doFetch = alephFetch();
      const ask = (path) =>
        doFetch(`${alephApi()}${path}`).then((r) => (r.ok ? r.json() : null));
      const [balance, history] = await Promise.all([
        ask(`/api/v0/addresses/${account}/balance`),
        ask(`/api/v0/addresses/${account}/credit_history?pagination=6`),
      ]);
      if (!balance) return null;
      const amount = Number(balance.credit_balance ?? 0);
      const rows = (history?.credit_history ?? []).filter(
        (r) => r.payment_method === "credit_expense",
      );
      let hourly = null;
      let mib = null;
      // The newest row can be a partial hour: the first one with another at
      // least an hour before it says what an hour costs.
      for (let i = 0; i + 1 < rows.length; i++) {
        const gap =
          (Date.parse(rows[i].message_timestamp) -
            Date.parse(rows[i + 1].message_timestamp)) /
          3_600_000;
        if (gap >= 0.95) {
          hourly = Math.abs(Number(rows[i].amount));
          mib =
            rows[i].expense_size_mib != null
              ? Number(rows[i].expense_size_mib)
              : null;
          break;
        }
      }
      const perHour =
        hourly ??
        (shippedBytes > 0
          ? ((shippedBytes / 1048576) * CREDITS_PER_MIB_DAY) / 24
          : null);
      const days = perHour && perHour > 0 ? amount / perHour / 24 : null;
      credits = {
        address: account,
        credits: amount,
        hourly,
        mib,
        days,
        at: Date.now(),
      };
      emit("credits", { ...credits });
      emitState();
      return { ...credits };
    } catch {
      return null;
    }
  }

  /** @type {Archive} */
  const archive = {
    status,

    on(type, listener) {
      if (!listeners.has(type)) {
        throw new Error(
          `No such event "${type}": one of ${ARCHIVE_EVENTS.join(", ")}`,
        );
      }
      listeners.get(type).add(listener);
      return () => listeners.get(type).delete(listener);
    },

    off(type, listener) {
      listeners.get(type)?.delete(listener);
    },

    async unlock() {
      return run("unlocking", "unlock", async () => {
        const answer = await unlock();
        const next = sealingFrom(answer);
        sealing = next;
        sealed = sealedStorage(storage, next);
        unlocked = {
          ...(typeof answer.refFor === "function"
            ? { refFor: answer.refFor }
            : {}),
          ...(answer.signer ? { signer: answer.signer } : {}),
        };
        const saved = await sealed.get(names.settings);
        if (saved && offered.has(saved.provider)) {
          settings = { ...settings, provider: saved.provider };
        }
        if (saved && "owner" in saved) {
          settings = { ...settings, owner: saved.owner ?? null };
        }
        return { address: unlocked.signer?.address ?? null };
      });
    },

    async lock() {
      await archive.stop();
      await dropWatcher();
      sealing = null;
      sealed = null;
      unlocked = null;
      listed = null;
      credits = null;
      emitState();
    },

    async start() {
      if (mode !== "live") {
        throw new Error(
          "A manual archive ships on backupNow(); start() is for mode 'live'",
        );
      }
      if (running) return;
      await run("starting", "start", async () => {
        const w = await ensureWatcher();
        await w.live.start();
        running = true;
      });
    },

    async stop() {
      running = false;
      await watcher?.live.stop();
      emitState();
    },

    async backupNow() {
      return run("shipping", "backup", async () => {
        const w = await ensureWatcher();
        const shipped = await w.live.flush();
        return shipped && lastShipped ? { ...lastShipped } : null;
      });
    },

    providerInfo() {
      return [...offered.values()].map(({ kind, secret, transport }) => ({
        kind,
        secret,
        transport,
      }));
    },

    async hasSecret(kind) {
      requireUnlocked();
      if (!offered.get(kind)?.secret) return true;
      return Boolean(await sealed.get(names.secret(kind)));
    },

    async setSecret(kind, secret) {
      requireUnlocked();
      if (!offered.has(kind)) {
        throw new Error(`"${kind}" is not one of the stores offered`);
      }
      const value = String(secret ?? "").trim();
      if (value) await sealed.set(names.secret(kind), value);
      else await sealed.remove(names.secret(kind));
      // A driver built with the old key is built again.
      if (watcher?.kind === kind) await restartWatcher();
      emitState();
    },

    async choose(kind) {
      requireUnlocked();
      if (!offered.has(kind)) {
        throw new Error(`"${kind}" is not one of the stores offered`);
      }
      settings = { ...settings, provider: kind };
      await sealed.set(names.settings, settings);
      listed = null;
      credits = null;
      await restartWatcher();
      emitState();
    },

    async setOwner(address) {
      requireUnlocked();
      const next =
        address == null || String(address).trim() === ""
          ? null
          : String(address).trim();
      settings = { ...settings, owner: next };
      await sealed.set(names.settings, settings);
      listed = null;
      credits = null;
      await restartWatcher();
      emitState();
    },

    async list({ address, scope } = {}) {
      return run("listing", "list", async () => {
        const { kind, ref } = await chainFor({ address, scope });
        const backend =
          watcher?.kind === kind && watcher.ref === ref
            ? watcher.backend
            : await buildBackend(kind, ref);
        listed = await listItems(kind, ref, backend);
        return listed.map((item) => ({ ...item }));
      });
    },

    async restore(item, { address, scope } = {}) {
      return run("restoring", "restore", async () => {
        if (!orbitdb?.ipfs?.blockstore) {
          throw new Error("A restore needs `orbitdb`, to put the blocks into");
        }
        const { kind, ref } = await chainFor({ address, scope });
        const backend =
          watcher?.kind === kind && watcher.ref === ref
            ? watcher.backend
            : await buildBackend(kind, ref);
        // What was written here and not shipped goes out first: the watcher is
        // rebased below, and would count it as shipped.
        if (watcher && watcher.live.status().pending > 0) {
          await watcher.live.flush().catch(() => {});
        }

        const items = await listItems(kind, ref, backend);
        const increments = [];
        let skipped = 0;
        for (const listedItem of items) {
          try {
            const increment = await readIncrement(
              await backend.getBlob(listedItem.id),
            );
            increments.push({ id: listedItem.id, ...increment });
          } catch {
            // Not an increment, or not sealed with this key: counted, not fatal.
            skipped++;
          }
        }
        let chosen = increments;
        if (item != null) {
          const id = typeof item === "string" ? item : item.id;
          const target = increments.find((increment) => increment.id === id);
          if (!target) {
            throw new Error(
              "That backup is not among what the store keeps, or could not be read",
            );
          }
          // A backup is everything up to it: the increments before it, and itself.
          chosen = increments.filter(
            (increment) =>
              increment.manifest.sequence <= target.manifest.sequence,
          );
        }
        if (chosen.length === 0) {
          throw new Error("The store keeps nothing this archive can restore");
        }

        // Two devices number their chains on their own, so a sequence may come
        // twice, and a gap is entries nobody has: both are joined, and named.
        const merged = mergeIncrements({ increments: chosen });
        // Every block into the blockstore first, so opening a database finds
        // its manifest and its access controller with the network off.
        for (const [name, { bytes }] of merged.blocks) {
          await orbitdb.ipfs.blockstore.put(CID.parse(name), bytes);
        }
        const held = new Map(
          (await currentDatabases()).map(([, database]) => [
            String(database.address),
            database,
          ]),
        );
        const described = merged.metadata.databases;
        // A write list kept in a database of its own is joined with the
        // database it guards (#214), not opened here.
        const lists = new Set(
          described
            .filter(
              (d) =>
                d.accessController &&
                described.some(
                  (x) => String(x.address) === String(d.accessController),
                ),
            )
            .map((d) => String(d.accessController)),
        );
        const restoredDatabases = [];
        for (const d of described) {
          const where = String(d.address);
          if (lists.has(where)) continue;
          const database =
            held.get(where) ??
            (open ? await open(where) : await orbitdb.open(where));
          const joined = await joinIncrements(database, {
            increments: chosen,
            orbitdb,
            blockstore: orbitdb.ipfs.blockstore,
            allowGaps: true,
          });
          restoredDatabases.push({
            address: where,
            joined: joined.joined,
            heads: joined.heads,
            database,
          });
        }
        // What came back is not shipped again: a database the host names now
        // (one `open` just brought back, say) is watched first, so the rebase
        // counts it as shipped too. A device with no watcher yet takes the
        // same from the store's newest increment when it starts one.
        if (watcher) {
          await ensureWatcher().catch(() => {});
          await watcher?.live.rebase();
        }

        lastRestored = {
          provider: kind,
          via: offered.get(kind).transport,
          increments: chosen.length,
          skipped,
          sequence: Math.max(
            ...chosen.map((increment) => increment.manifest.sequence),
          ),
          gaps: merged.gaps,
          duplicates: [...new Set(merged.duplicates)],
          databases: restoredDatabases.map((r) => ({
            address: r.address,
            joined: r.joined,
            heads: r.heads,
          })),
          at: new Date().toISOString(),
        };
        emit("restored", copy(lastRestored));
        return { ...copy(lastRestored), databases: restoredDatabases };
      });
    },

    async credits() {
      requireUnlocked();
      return refreshCredits();
    },

    async forget({ address, scope, reason } = {}) {
      return run("deleting", "delete", async () => {
        const { kind, ref, key } = await chainFor({ address, scope });
        const wasRunning = running;
        await archive.stop();
        await dropWatcher();
        let forgotten = 0;
        let refused = 0;
        let pending = 0;
        if (isBuiltInAleph(kind)) {
          const signer = requireSigner();
          const { createAlephForget, forgetAlephStores } =
            await import("./backends/aleph-pin.js");
          const result = await forgetAlephStores({
            owner: payer(),
            channel: app.channel,
            ...(ref ? { ref } : {}),
            forget: createAlephForget({
              sender: signer.address,
              ...(settings.owner ? { owner: settings.owner } : {}),
              sign: (_address, text) => signer.sign(text),
              channel: app.channel,
              apiHost: alephApi(),
              fetch: alephFetch(),
            }),
            reason: reason ?? `archive deleted by its owner (${app.id})`,
            apiHost: alephApi(),
            fetch: alephFetch(),
            ...(alephOptions().confirm
              ? { settle: alephOptions().confirm }
              : {}),
          });
          forgotten = result.forgotten.length;
          refused = result.rejected.length + result.failed.length;
          pending = result.pending.length;
        } else {
          const backend = await buildBackend(kind, ref);
          for (const listedItem of await listItems(kind, ref, backend)) {
            try {
              if (typeof backend.remove !== "function") {
                throw new Error(`${kind} cannot delete`);
              }
              await backend.remove(listedItem.id);
              forgotten++;
            } catch {
              refused++;
            }
          }
        }
        // The chain's memory of what was shipped is memory of what is gone:
        // the next increment carries everything again.
        await sealed.remove(key);
        listed = [];
        lastShipped = null;
        if (wasRunning) await archive.start();
        return { forgotten, refused, pending };
      });
    },
  };

  return archive;
}

/**
 * @typedef {object} Archive
 * @property {() => object} status - a snapshot, with no secret in it
 * @property {(type: string, listener: Function) => () => void} on - returns `off`
 * @property {(type: string, listener: Function) => void} off
 * @property {() => Promise<{ address: string|null }>} unlock
 * @property {() => Promise<void>} lock
 * @property {() => Promise<void>} start - live mode
 * @property {() => Promise<void>} stop
 * @property {() => Promise<object|null>} backupNow - what went out, or null when nothing was new
 * @property {() => Array<{ kind: string, secret: boolean, transport: string }>} providerInfo
 * @property {(kind: string) => Promise<boolean>} hasSecret
 * @property {(kind: string, secret: string) => Promise<void>} setSecret - sealed; empty removes it
 * @property {(kind: string) => Promise<void>} choose
 * @property {(address: string|null) => Promise<void>} setOwner
 * @property {(options?: { address?: string, scope?: "account" }) => Promise<object[]>} list
 * @property {(item?: object|string, options?: { address?: string, scope?: "account" }) => Promise<object>} restore
 * @property {() => Promise<object|null>} credits
 * @property {(options?: { address?: string, scope?: "account", reason?: string }) => Promise<{ forgotten: number, refused: number, pending: number }>} forget
 */

export default createArchive;
