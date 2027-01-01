// Two backups of a synthetic OrbitDB database, made by this package's own code:
//   out/plain.car    the CAR as it is, its root the database's manifest
//   out/tiny.car     one block in a CAR below 127 bytes
//   out/small.car    the same just above 127 bytes
//   out/sealed.bin   the same database as an app backup, sealed with AES-GCM
// Nothing in them is real, because whatever is uploaded is public.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webcrypto } from "node:crypto";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { buildAppBackup } from "../../lib/app-backup.js";
import { createCARFromBlocks } from "../../lib/backup-car.js";
import { extractDatabaseBlocks } from "../../lib/extract-blocks.js";
import { createHeliaOrbitDB } from "../../lib/utils.js";

const out = join(import.meta.dirname, "out");
await mkdir(out, { recursive: true });

// Fresh random bytes each time, so that no index has seen the CID before.
for (const [name, size] of [
  ["tiny", 8],
  ["small", 40],
]) {
  const bytes = webcrypto.getRandomValues(new Uint8Array(size));
  const cid = CID.createV1(raw.code, await sha256.digest(bytes));
  const car = await createCARFromBlocks(
    new Map([[cid.toString(), { cid, bytes }]]),
    cid.toString(),
  );
  if (car.length < 127 !== (name === "tiny"))
    throw new Error(`${name}.car has ${car.length} bytes`);
  await writeFile(join(out, `${name}.car`), car);
  console.log(`${name}.car ${car.length} bytes`);
}
if (process.argv[2] === "small") process.exit(0); // leaves the two large backups alone

const work = await mkdtemp(join(tmpdir(), "fp-spike-"));
const back = process.cwd();
process.chdir(work); // OrbitDB writes its directories where it is started
process.env.LIBP2P_LISTEN_ADDRS = "/ip4/127.0.0.1/tcp/0";

const node = await createHeliaOrbitDB("-spike", {
  useBootstrap: false,
  useDHT: false,
  autoDial: false,
});
try {
  const db = await node.orbitdb.open("spike-216", {
    type: "documents",
    sync: false,
  });
  const run = process.env.SPIKE_RUN ?? new Date().toISOString();
  for (let n = 0; n < 40; n++) {
    await db.put({
      _id: `synthetic-${n}`,
      run,
      text: `synthetic line ${n} `.repeat(3500),
    });
  }
  const { blocks, manifestCID } = await extractDatabaseBlocks(db);
  const car = await createCARFromBlocks(blocks, manifestCID);
  const key = webcrypto.getRandomValues(new Uint8Array(32)); // thrown away: the test compares bytes, it does not open them
  const sealed = await buildAppBackup({
    app: "spike-216",
    databases: { synthetic: db },
    key,
  });
  await writeFile(join(out, "plain.car"), car);
  await writeFile(join(out, "sealed.bin"), sealed.bytes);
  const inner = [...blocks.keys()].find((cid) => cid !== manifestCID);
  await writeFile(
    join(out, "fixtures.json"),
    JSON.stringify(
      {
        root: manifestCID,
        inner,
        blocks: blocks.size,

        plainBytes: car.length,
        sealedBytes: sealed.bytes.length,
      },
      null,
      2,
    ),
  );
  console.log(
    `plain.car ${car.length} bytes, ${blocks.size} blocks, root ${manifestCID}; sealed.bin ${sealed.bytes.length} bytes`,
  );
} finally {
  await node.orbitdb.stop().catch(() => {});
  await node.helia.stop().catch(() => {});
  process.chdir(back);
  await rm(work, { recursive: true, force: true });
}
process.exit(0);
