// The part that needs a funded calibration account (`npm run account`). It uploads the
// synthetic backups from a page under pad's policy plus 'wasm-unsafe-eval'.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { calibration } from "@filoz/synapse-sdk";
import { chromium } from "playwright-core";
import { createWalletClient, http, publicActions } from "viem";
import { RPC, balances, readAccount } from "./account.mjs";
import { watchIndex } from "./index-watch.mjs";
import { buildPage, serve } from "./serve.mjs";

const watching = [];

const out = `${import.meta.dirname}/out`;
const only = process.argv.slice(2); // names of uploads; none means all
const reportFile = `${out}/upload${only.length ? `-${only.join("-")}` : ""}.json`;
const { account } = await readAccount();
const before = await balances(account.address);
console.log("before", before);
await mkdir(out, { recursive: true });
await buildPage();
const { origins, close } = await serve();
const browser = await chromium.launch();
const context = await browser.newContext();

const wallet = createWalletClient({
  account,
  chain: calibration,
  transport: http(RPC),
}).extend(publicActions);
const asked = [];
await context.exposeBinding("__wallet", async (_, method, params) => {
  asked.push(method);
  try {
    if (method === "eth_requestAccounts" || method === "eth_accounts")
      return { result: [account.address] };
    if (method === "eth_signTypedData_v4") {
      const typed = JSON.parse(params[1]);
      return { result: await account.signTypedData(typed) };
    }
    if (method === "eth_sendTransaction") {
      const { to, data, value } = params[0];
      return {
        result: await wallet.sendTransaction({
          to,
          data,
          value: value ? BigInt(value) : 0n,
        }),
      };
    }
    return { result: await wallet.request({ method, params }) };
  } catch (error) {
    return { error: String(error?.shortMessage ?? error).slice(0, 300) };
  }
});
await context.addInitScript(() => {
  window.ethereum = {
    request: async ({ method, params }) => {
      const { result, error } = await window.__wallet(method, params);
      if (error) throw new Error(error);
      return result;
    },
  };
});

// Every host the page talks to. The telemetry host is answered here, so nothing reaches it.
let hosts = {};
context.on("request", (request) => {
  const { host } = new URL(request.url());
  if (!host.startsWith("127.0.0.1"))
    hosts[`${request.method()} ${host}`] =
      (hosts[`${request.method()} ${host}`] ?? 0) + 1;
});
await context.route(/betterstackdata\.com/, (route) =>
  route.fulfill({
    status: 202,
    headers: { "access-control-allow-origin": "*" },
    body: "",
  }),
);
const page = await context.newPage();
page.on("websocket", (socket) => {
  const name = `WS ${new URL(socket.url()).host}`;
  hosts[name] = (hosts[name] ?? 0) + 1;
});
// The page itself needs 'wasm-unsafe-eval' to hash; an upload in a worker has to do without.
const policy = only.includes("worker") ? "pad" : "wasm";
await page.goto(origins[policy].url);
await page.waitForFunction(() => document.title === "ready");

const report = {
  at: new Date().toISOString(),
  address: account.address,
  before,
};
const step = async (name, work) => {
  const start = Date.now();
  asked.length = 0;
  hosts = {};
  const outcome = await work().catch((error) => ({
    ok: false,
    error: String(error).slice(0, 400),
  }));
  report[name] = {
    ...outcome,
    wallet: [...asked],
    hosts,
    tookSeconds: Math.round((Date.now() - start) / 1000),
  };
  await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    `${name}: ${outcome.ok ? "ok" : `FAILED ${outcome.error}`} (${report[name].tookSeconds} s), wallet asked for ${asked.join(", ") || "nothing"}`,
  );
  return outcome;
};
const run = (name, ...args) =>
  page.evaluate(
    ([method, rest]) => window.spike[method](...rest),
    [name, args],
  );

const sizes = JSON.parse(await readFile(`${out}/fixtures.json`));
const funded = await step("fund", () =>
  run("fund", [sizes.sealedBytes + 1000, sizes.plainBytes, 200]),
);
if (funded.ok) {
  await step("login", () => run("login", "hour", 3600));
  if (!only.length) await step("loginShort", () => run("login", "short", 75));
  const uploads = {
    sealed: () =>
      run("upload", { file: "sealed.bin", wrapped: true, session: "hour" }),
    plain: () => run("upload", { file: "plain.car" }),
    tiny: () =>
      run("upload", { file: "tiny.car", session: "hour", telemetry: true }),
    small: () => run("upload", { file: "small.car", session: "hour" }),
    worker: () =>
      run("upload", {
        file: "sealed.bin",
        wrapped: true,
        session: "hour",
        inWorker: true,
      }),
  };
  for (const [name, upload] of Object.entries(uploads)) {
    if (only.length ? !only.includes(name) : name === "worker") continue;
    const { ok, value } = await step(name, upload);
    if (!ok) continue;
    const confirmed =
      value.events.find(({ type }) => type === "piecesConfirmed")?.at ??
      value.seconds;
    const since = value.startedAt + confirmed * 1000;
    const { root, inner, sha256, result } = value;
    await appendFile(
      `${out}/uploaded.jsonl`,
      `${JSON.stringify({ name, root, inner, sha256, since, copies: result.copies, pieceCid: result.pieceCid })}\n`,
    );
    watching.push(
      watchIndex({ root, inner, since }).then((index) => {
        report[name].index = index;
        console.log(
          `   cid.contact on ${name}: ${index.listedAfterSeconds == null ? "not listed after 240 s" : `listed ${index.listedAfterSeconds} s after confirmation, inner blocks listed: ${index.inner.filter(({ providers }) => providers.length).length} of ${index.inner.length} asked`}`,
        );
      }),
    );
    for (const copy of value.result.copies) {
      const back = await run("fetchBack", copy.retrievalUrl);
      console.log(
        `   copy at provider ${copy.providerId}: ${back.ok ? `${back.value.status}, ${back.value.bytes} bytes, same bytes: ${back.value.sha256 === value.sha256}, ${back.value.ms} ms` : back.error}`,
      );
      (report[name].fetchedBack ??= []).push({
        providerId: copy.providerId,
        ...back,
        identical: back.value?.sha256 === value.sha256,
      });
    }
  }
  if (!only.length)
    await step("expired", () =>
      run("upload", { file: "tiny.car", session: "short" }),
    );
}
await Promise.all(watching);
report.violations = await page.evaluate(() => window.spike.violations());
report.after = await balances(account.address).catch(
  (error) => error.shortMessage,
);
await writeFile(reportFile, `${JSON.stringify(report, null, 2)}\n`);
console.log("after", report.after);
await browser.close();
close();
process.exit(0);
