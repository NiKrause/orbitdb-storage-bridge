/**
 * @fileoverview A database's access controller, as a backup has to carry it
 * (#214).
 *
 * A node that has nothing opens a database by its address, reads the manifest,
 * and builds the access controller the manifest names before it hands the
 * database back. So a backup that is to restore on such a node carries that
 * controller too, and what that means depends on the kind:
 *
 * - **`/ipfs/<cid>`** (`IPFSAccessController`): one block, the write list.
 * - **`/orbitdb/<cid>`** (`OrbitDBAccessController`): the address of a second
 *   database, a keyvalue store that holds the write list and its grants.
 *   Opening the first database opens this one, so its manifest and its own
 *   access controller have to be there; and its entries and their writers'
 *   identities, or the grants are gone and every entry of a granted writer is
 *   refused when it is joined.
 *
 * The blocks are read here; the second database's entries are the caller's,
 * who archives it as a database of its own, ahead of the one it guards.
 *
 * Imports nothing that logs, so `live-backup.js` stays as light as it is.
 */

import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";

/** How a manifest names an access controller that is a database of its own. */
export const ORBITDB_ACCESS_CONTROLLER = "/orbitdb/";

/**
 * The address of the database an access controller keeps its write list in,
 * or null when it is no such controller.
 *
 * @param {unknown} accessController - as a manifest names it, or an open
 *   controller's `address`
 * @returns {string|null}
 */
export function accessControllerDatabase(accessController) {
  return typeof accessController === "string" &&
    accessController.startsWith(ORBITDB_ACCESS_CONTROLLER)
    ? accessController
    : null;
}

/**
 * The error for a database whose write list a backup cannot take along.
 *
 * @param {object} database - the database it guards
 * @param {string} accessController - the write list's address
 * @param {string} how - what the caller can do about it
 */
export function accessControllerNotArchived(database, accessController, how) {
  const error = new Error(
    `${database?.address ?? "A database"} keeps its write list in a database of its own ` +
      `(${accessController}). A backup without it does not restore on a device that has ` +
      `nothing: the database will not open there. ${how}`,
  );
  error.name = "AccessControllerNotArchivedError";
  Object.assign(error, {
    database: String(database?.address ?? ""),
    accessController,
  });
  return error;
}

/** The error for an access-controller block this node cannot read. */
function accessControllerMissing(accessController, hash, cause) {
  const error = new Error(
    `The access controller ${accessController} cannot be read here` +
      (hash ? ` (block ${hash} is missing)` : "") +
      ": a backup without it does not restore on a device that has nothing.",
    cause ? { cause } : undefined,
  );
  error.name = "AccessControllerMissingError";
  Object.assign(error, { accessController, ...(hash ? { hash } : {}) });
  return error;
}

/**
 * The blocks an access controller is made of: for `/ipfs/` its write list,
 * for `/orbitdb/` the write list's database manifest and that database's own
 * access controller.
 *
 * A block this node does not have is an error, not a gap: the backup would
 * restore everything except the possibility of opening it. A controller of a
 * kind this package does not know is the application's: its block is taken
 * along when its address ends in a CID this node has, and nothing is refused.
 *
 * @param {(hash: string) => Promise<Uint8Array|undefined|null>} get - a block
 *   by the name OrbitDB uses, e.g. `database.log.storage.get`
 * @param {string} accessController - as the manifest names it
 * @returns {Promise<Array<{ hash: string, bytes: Uint8Array, source: string }>>}
 * @throws {Error} `AccessControllerMissingError`
 */
export async function accessControllerBlocks(get, accessController, depth = 0) {
  const match = /^\/([^/]+)\/(.+)$/.exec(String(accessController ?? ""));
  const kind = match?.[1];
  const hash = match?.[2];
  const known = kind === "ipfs" || kind === "orbitdb";
  const parsed = (() => {
    try {
      return hash ? CID.parse(hash) : null;
    } catch {
      return null;
    }
  })();
  if (!parsed) {
    if (known) throw accessControllerMissing(accessController);
    return [];
  }
  const bytes = await Promise.resolve()
    .then(() => get(hash))
    .catch(() => null);
  if (!bytes) {
    if (known) throw accessControllerMissing(accessController, hash);
    return [];
  }
  if (kind !== "orbitdb") return [{ hash, bytes, source: "access_controller" }];

  // The write list's database: its manifest, and the controller that one names.
  let inner;
  try {
    inner = dagCbor.decode(bytes)?.accessController;
  } catch (cause) {
    throw accessControllerMissing(accessController, hash, cause);
  }
  if (typeof inner !== "string" || depth > 3) {
    throw accessControllerMissing(accessController, hash);
  }
  return [
    { hash, bytes, source: "access_controller_manifest" },
    ...(await accessControllerBlocks(get, inner, depth + 1)),
  ];
}

/**
 * The open database an OrbitDB access controller keeps its write list in.
 *
 * One the caller listed comes first. Otherwise `orbitdb.open(address)`, which
 * hands back the instance the controller opened for itself, with whatever
 * options the application's controller gave it (a sealed list stays sealed):
 * OrbitDB keeps one instance per address while it is open, and it is open as
 * long as the database it guards is.
 *
 * @param {object} database - an open OrbitDB database
 * @param {object} [options]
 * @param {{ open: Function }} [options.orbitdb]
 * @param {object[]} [options.among] - databases the caller listed
 * @param {string} [options.how] - for the error: what the caller can do
 * @returns {Promise<object|null>} null when the database's controller is no database
 * @throws {Error} `AccessControllerNotArchivedError` when there is no way to reach it
 */
export async function openAccessControllerDatabase(
  database,
  {
    orbitdb,
    among = [],
    how = "Pass `orbitdb`, or list that database too.",
  } = {},
) {
  const address = accessControllerDatabase(database?.access?.address);
  if (!address || address === String(database.address)) return null;
  const listed = among.find((d) => String(d?.address) === address);
  if (listed) return listed;
  if (typeof orbitdb?.open !== "function") {
    throw accessControllerNotArchived(database, address, how);
  }
  return orbitdb.open(address);
}
