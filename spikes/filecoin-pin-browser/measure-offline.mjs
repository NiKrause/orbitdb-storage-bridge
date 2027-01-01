// Everything that needs no funds: WebAssembly under a CSP, telemetry, wallets, session keys.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as Piece from "@filoz/synapse-core/piece";
import * as browsers from "playwright-core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildPage, serve } from "./serve.mjs";

const RPC = "https://api.calibration.node.glif.io/rpc/v1";
const root = import.meta.dirname;
const names = ["chromium", "firefox", "webkit"];
const only = process.argv.slice(2); // names of checks; none means all
const started = Date.now();
await buildPage();
const { origins, frame, close } = await serve();
const SIZE = 1_000_000;
const expected = (
  await Piece.calculate(
    Uint8Array.from({ length: SIZE }, (_, n) => (n * 31 + 7) % 251),
  )
).toString();

/** All checks in one browser, side by side. */
async function measure(name) {
  const browser = await browsers[name].launch();
  /** A page under one policy, with every request it makes written down. */
  async function open(policy, { wallet } = {}) {
    const context = await browser.newContext();
    const requests = [];
    const asked = [];
    await context.route(/betterstackdata\.com/, (route) => {
      requests.push(
        `${route.request().method()} ${new URL(route.request().url()).host}`,
      );
      return route.fulfill({
        status: 202,
        headers: { "access-control-allow-origin": "*" },
        body: "",
      });
    });
    if (wallet) {
      // The key stays in this process; the page sees an EIP-1193 provider, as from an extension.
      await context.exposeBinding("__wallet", async (_, method, params) => {
        asked.push({ method, params });
        if (method === "eth_requestAccounts" || method === "eth_accounts")
          return { result: [wallet.address] };
        if (method === "eth_signTypedData_v4")
          return { result: await wallet.signTypedData(JSON.parse(params[1])) };
        if (method === "eth_sendTransaction")
          return { error: "spike: not sent, the account has no funds" };
        const response = await fetch(RPC, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: params ?? [],
          }),
        });
        const { result, error } = await response.json();
        return error ? { error: error.message } : { result };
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
    }
    const page = await context.newPage();
    await page.goto(origins[policy].url);
    await page.waitForFunction(() => document.title === "ready", null, {
      timeout: 15_000,
    });
    return { page, requests, asked };
  }

  const checks = {
    // The same hash under pad's policy, the same plus 'wasm-unsafe-eval', and none at all.
    wasm: async () => {
      const rows = {};
      await Promise.all(
        ["pad", "pad-header", "wasm", "none"].map(async (policy) => {
          const { page } = await open(policy);
          const main = await page.evaluate((n) => window.spike.hash(n), SIZE);
          const worker = await page.evaluate(
            (n) => window.spike.hashInWorker(n),
            SIZE,
          );
          rows[policy] = {
            main,
            worker,
            matchesNode: {
              main: main.value?.cid === expected,
              worker: worker.value?.pieceCid === expected,
            },
            violations: await page.evaluate(() => window.spike.violations()),
          };
        }),
      );
      return rows;
    },
    telemetry: async () => {
      const run = async (disabled) => {
        const { page, requests } = await open("wasm");
        await page.evaluate((off) => window.spike.telemetry(off), disabled);
        await page.waitForTimeout(500);
        return requests;
      };
      const [on, off] = await Promise.all([run(false), run(true)]);
      return { leftOn: on, disabled: off };
    },
    frames: async () => {
      const run = async (policy) => {
        const { page } = await open(policy);
        const result = await page.evaluate(
          (url) => window.spike.frame(url),
          frame.url,
        );
        return {
          result,
          violations: await page.evaluate(() => window.spike.violations()),
        };
      };
      const [underNone, allowed] = await Promise.all([
        run("pad"),
        run("frames"),
      ]);
      return { underNone, allowed };
    },
    wallet: async () => {
      const { page, asked } = await open("wasm", {
        wallet: privateKeyToAccount(generatePrivateKey()),
      });
      const injected = await page.evaluate(() => window.spike.injected());
      const methodsForSigning = asked.splice(0).map(({ method }) => method);
      const sessionKey = await page.evaluate(() => window.spike.sessionKey());
      return {
        injected,
        methodsForSigning,
        sessionKey,
        methodsForLogin: asked.map(({ method }) => method),
        loginTransaction: asked.find(
          ({ method }) => method === "eth_sendTransaction",
        )?.params[0],
      };
    },
    // A sealed blob can be wrapped as a UnixFS file. A CAR is refused.
    wrap: async () => {
      const { page } = await open("pad");
      const wrap = (name) =>
        page.evaluate(
          async (path) =>
            window.spike.wrap(
              new Uint8Array(await (await fetch(path)).arrayBuffer()),
            ),
          `/out/${name}`,
        );
      return {
        sealed: await wrap("sealed.bin"),
        plainCar: await wrap("plain.car"),
        fixtures: JSON.parse(await readFile(`${root}/out/fixtures.json`)),
      };
    },
  };

  const report = { version: browser.version() };
  await Promise.all(
    Object.entries(checks)
      .filter(([check]) => !only.length || only.includes(check))
      .map(async ([check, run]) => {
        report[check] = await run().catch((error) => ({
          failed: String(error).slice(0, 500),
        }));
      }),
  );
  await browser.close();
  return report;
}

const report = { at: new Date().toISOString() };
await Promise.all(
  names.map(async (name) => {
    report[name] = await measure(name).catch((error) => ({
      failed: String(error).slice(0, 500),
    }));
  }),
);
close();
report.seconds = Math.round((Date.now() - started) / 1000);
await mkdir(`${root}/out`, { recursive: true });
await writeFile(
  `${root}/out/offline${only.length ? `-${only.join("-")}` : ""}.json`,
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(JSON.stringify(report, null, 2));
