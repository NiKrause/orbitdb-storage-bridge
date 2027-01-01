// Three throwaway Kubo nodes fetch what measure-upload.mjs uploaded: a stock one, one that
// only knows the DHT, and one that may not fetch over HTTPS. Each gets 150 s per CID, because
// the control file alone took up to 53 s over the DHT.
// They do not announce what they fetched, so none of them can serve another.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const out = join(import.meta.dirname, "out");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// The CID public gateway checkers use, found over the DHT: shows that a node works at all.
const CONTROL = "bafybeifx7yeb55armcsxwwitkymga5xf53dxiarykms3ygqic223w5sk3m";

const uploaded = Object.fromEntries(
  (await readFile(join(out, "uploaded.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse)
    .map((entry) => [entry.name, entry]),
);
const sealed = sha256(await readFile(join(out, "sealed.bin")));
const nodes = {
  stock: {},
  dhtOnly: { "Routing.Type": "dht" },
  withoutHttp: { "HTTPRetrieval.Enabled": false },
};

// Kubo gives a provider 5 s to answer. What does a plain request need, and how busy is this machine?
async function line() {
  const start = Date.now();
  const status = await fetch(
    "https://calib.ezpdpz.net/ipfs/bafkqaaa?format=raw",
    { method: "HEAD", signal: AbortSignal.timeout(20_000) },
  ).then(
    ({ status }) => status,
    (error) => error.name,
  );
  return { load: Math.round(loadavg()[0]), status, ms: Date.now() - start };
}

async function measure(name, settings) {
  const repo = await mkdtemp(join(tmpdir(), `kubo-${name}-`));
  const env = {
    ...process.env,
    IPFS_PATH: repo,
    GOLOG_LOG_LEVEL: "error,httpnet=debug",
  };
  const ipfs = (...args) =>
    run("ipfs", args, {
      env,
      encoding: "buffer",
      maxBuffer: 64e6,
      timeout: 160_000,
    });
  await ipfs("init", "--profile=randomports");
  const config = {
    ...settings,
    "Addresses.API": "/ip4/127.0.0.1/tcp/0",
    "Addresses.Gateway": "/ip4/127.0.0.1/tcp/0",
    "Discovery.MDNS.Enabled": false,
    "Provide.Enabled": false,
  };
  for (const [key, value] of Object.entries(config))
    await ipfs("config", "--json", key, JSON.stringify(value));
  const daemon = spawn("ipfs", ["daemon"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  try {
    await new Promise((resolve, reject) => {
      const read = (chunk) =>
        (text += chunk).includes("Daemon is ready") && resolve();
      daemon.stdout.on("data", read);
      daemon.stderr.on("data", read);
      daemon.on("exit", () => reject(new Error(text.slice(-300))));
      setTimeout(
        () => reject(new Error(`not ready: ${text.slice(-300)}`)),
        30_000,
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    const fetchOne = async (command, cid, check = () => true) => {
      const start = Date.now();
      try {
        const { stdout } = await ipfs(...command, "--timeout=150s", cid);
        return {
          ok: true,
          seconds: (Date.now() - start) / 1000,
          bytes: stdout.length,
          identical: check(stdout),
        };
      } catch (error) {
        return {
          ok: false,
          seconds: (Date.now() - start) / 1000,
          error: String(error.stderr ?? error)
            .trim()
            .slice(0, 200),
        };
      }
    };
    const tests = { control: () => fetchOne(["cat"], CONTROL) };
    if (uploaded.sealed)
      tests.sealedRoot = () =>
        fetchOne(
          ["cat"],
          uploaded.sealed.root,
          (bytes) => sha256(bytes) === sealed,
        );
    if (uploaded.plain) {
      tests.plainRoot = () => fetchOne(["block", "get"], uploaded.plain.root);
      tests.plainInner = () =>
        fetchOne(["block", "get"], uploaded.plain.inner[0]);
    }
    const before = await line();
    const results = await Promise.all(
      Object.entries(tests).map(async ([test, work]) => [test, await work()]),
    );
    const https = (text.match(/connect success to \S+/g) ?? []).length;
    return {
      ...Object.fromEntries(results),
      httpsProvidersConnected: https,
      line: [before, await line()],
    };
  } finally {
    const gone = new Promise((resolve) => daemon.once("exit", resolve));
    daemon.kill("SIGTERM");
    await Promise.race([
      gone,
      new Promise((resolve) => setTimeout(resolve, 8_000)),
    ]);
    daemon.kill("SIGKILL");
    await rm(repo, { recursive: true, force: true });
  }
}

const report = {
  at: new Date().toISOString(),
  kubo: (await run("ipfs", ["version", "--number"])).stdout.trim(),
};
const work = async (name) => {
  report[name] = await measure(name, nodes[name]).catch((error) => ({
    failed: String(error).slice(0, 300),
  }));
};
await work("stock"); // alone, so that the others do not slow it down
await Promise.all([work("dhtOnly"), work("withoutHttp")]);
await writeFile(join(out, "kubo.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 1));
process.exit(0);
