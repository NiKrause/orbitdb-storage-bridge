// Fetches the uploads from each provider's /ipfs: every block of the plain CAR by its own CID, then
// each root as a CAR. One block per 1.1 s, because the providers answer 429 after about 20 quick ones.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { CarReader } from "@ipld/car";
import { CID } from "multiformats/cid";

const out = `${import.meta.dirname}/out`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
const uploaded = Object.fromEntries(
  (await readFile(`${out}/uploaded.jsonl`, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse)
    .map((entry) => [entry.name, entry]),
);

async function get(url) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (response && response.status !== 429)
      return {
        status: response.status,
        bytes: new Uint8Array(await response.arrayBuffer()),
      };
    await sleep(response ? 4_000 : 1_000);
  }
  return { status: "gave up" };
}

const report = { at: new Date().toISOString() };
await Promise.all(
  uploaded.plain.copies.map(async ({ providerId, retrievalUrl }) => {
    const cids = [uploaded.plain.root, ...uploaded.plain.inner];
    let verified = 0;
    for (const cid of cids) {
      const { status, bytes } = await get(
        new URL(`/ipfs/${cid}?format=raw`, retrievalUrl),
      );
      if (
        status === 200 &&
        Buffer.compare(CID.parse(cid).multihash.digest, sha256(bytes)) === 0
      )
        verified++;
      await sleep(1_100);
    }
    const asCar = {};
    for (const name of ["sealed", "plain"]) {
      const { status, bytes } = await get(
        new URL(`/ipfs/${uploaded[name].root}?format=car`, retrievalUrl),
      );
      if (status !== 200) asCar[name] = { status };
      else {
        let blocks = 0;
        for await (const _ of (await CarReader.fromBytes(bytes)).blocks())
          blocks++;
        asCar[name] = {
          bytes: bytes.length,
          blocks,
          sameBytesAsUploaded:
            sha256(bytes).toString("hex") === uploaded[name].sha256,
        };
      }
    }
    report[providerId] = {
      blocksVerified: `${verified} of ${cids.length}`,
      asCar,
    };
  }),
);
await writeFile(
  `${out}/providers.json`,
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(JSON.stringify(report, null, 1));
