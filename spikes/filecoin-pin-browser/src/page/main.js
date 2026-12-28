// The page under test. It only offers functions; measure-*.mjs drives them.
import * as Piece from "@filoz/synapse-core/piece";
import * as SessionKey from "@filoz/synapse-core/session-key";
import { Synapse, calibration } from "@filoz/synapse-sdk";
import { createCarFromFile } from "filecoin-pin/core/unixfs";
import { executeUpload } from "filecoin-pin/core/upload";
import { initializeSynapse } from "filecoin-pin/core/synapse";
import {
  configureTelemetry,
  flushTelemetry,
  recordUploadResult,
} from "filecoin-pin/core/telemetry";
import { createWalletClient, custom } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { signTypedData } from "viem/actions";

const say = (error) => String(error?.message ?? error).slice(0, 600);
const attempt = async (work) => {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: say(error) };
  }
};
const synthetic = (length) =>
  Uint8Array.from({ length }, (_, n) => (n * 31 + 7) % 251);

const violations = [];
document.addEventListener("securitypolicyviolation", (event) =>
  violations.push({
    directive: event.effectiveDirective,
    blocked: event.blockedURI,
  }),
);

window.spike = {
  violations: () => violations,

  hash: (length) =>
    attempt(async () => {
      const bytes = synthetic(length);
      const start = performance.now();
      const cid = (await Piece.calculate(bytes)).toString();
      return { cid, ms: Math.round(performance.now() - start) };
    }),

  hashInWorker: (length) =>
    attempt(
      () =>
        new Promise((resolve, reject) => {
          const worker = new Worker(
            new URL("./hash-worker.js", import.meta.url),
            { type: "module" },
          );
          setTimeout(
            () => reject(new Error("the worker did not answer in 10 s")),
            10_000,
          );
          worker.onerror = (event) =>
            reject(new Error(`worker: ${event.message || "blocked"}`));
          worker.onmessage = ({ data }) =>
            data.error ? reject(new Error(data.error)) : resolve(data);
          worker.postMessage(synthetic(length));
        }),
    ),

  // A made-up result: the runner answers the telemetry host itself, so nothing is delivered.
  telemetry: async (disabled) => {
    configureTelemetry({ disabled });
    recordUploadResult(
      {
        size: 1,
        copies: [{ providerId: 0n, role: "primary" }],
        failedAttempts: [],
      },
      "calibration",
    );
    await flushTelemetry();
  },

  wrap: (bytes) =>
    attempt(async () => {
      const { carBytes, rootCid } = await createCarFromFile(
        new File([bytes], "backup"),
      );
      return { root: rootCid.toString(), bytes: carBytes.length };
    }),

  frame: (url) =>
    new Promise((resolve) => {
      const frame = document.createElement("iframe");
      addEventListener(
        "message",
        ({ data }) => data === "frame-alive" && resolve("loaded"),
      );
      setTimeout(() => resolve("did not load"), 2_000);
      frame.src = url;
      document.body.append(frame);
    }),

  // The injected wallet as Synapse's account, without and with filecoin-pin's own setup.
  injected: async () => {
    const [address] = await window.ethereum.request({
      method: "eth_requestAccounts",
    });
    const typed = {
      domain: { name: "spike" },
      types: { T: [{ name: "n", type: "uint256" }] },
      primaryType: "T",
      message: { n: 1n },
    };
    const viaSynapse = await attempt(async () => {
      const synapse = Synapse.create({
        account: address,
        chain: calibration,
        transport: custom(window.ethereum),
        source: "spike",
      });
      return (
        await signTypedData(synapse.client, { account: address, ...typed })
      ).length;
    });
    const viaFilecoinPin = await attempt(async () => {
      const synapse = await initializeSynapse({
        account: address,
        chain: calibration,
      });
      return (
        await signTypedData(synapse.client, { account: address, ...typed })
      ).length;
    });
    return { viaSynapse, viaFilecoinPin };
  },

  // What the wallet is asked for when it authorises a key, and what the key may do before that.
  sessionKey: async () => {
    const [owner] = await window.ethereum.request({
      method: "eth_requestAccounts",
    });
    const privateKey = generatePrivateKey();
    const key = SessionKey.fromSecp256k1({
      privateKey,
      root: owner,
      chain: calibration,
    });
    const wallet = createWalletClient({
      account: owner,
      chain: calibration,
      transport: custom(window.ethereum),
    });
    const before = Math.floor(Date.now() / 1000);
    const call = SessionKey.loginCall({
      chain: calibration,
      address: key.address,
    });
    return {
      defaultLifetimeSeconds: Number(call.args[1]) - before,
      permissions: call.args[2].map((hash) => SessionKey.PermissionNames[hash]),
      login: await attempt(() =>
        SessionKey.login(wallet, { address: key.address }),
      ),
      unauthorised: await attempt(() =>
        initializeSynapse({
          walletAddress: owner,
          sessionKey: privateKey,
          chain: calibration,
          requiredPermissions: SessionKey.DefaultFwssPermissions,
        }),
      ),
    };
  },

  executeUpload,
};
document.title = "ready";
