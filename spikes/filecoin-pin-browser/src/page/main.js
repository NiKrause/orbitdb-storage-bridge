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
import { CarReader } from "@ipld/car";
import { createWalletClient, custom } from "viem";
import {
  generatePrivateKey,
  privateKeyToAccount,
  toAccount,
} from "viem/accounts";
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

const digest = async (bytes) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
const sessions = {};

/** The injected wallet as a viem account, the shape initializeSynapse() can use. */
const walletAccount = async () => {
  const [address] = await window.ethereum.request({
    method: "eth_requestAccounts",
  });
  const wallet = createWalletClient({
    account: address,
    chain: calibration,
    transport: custom(window.ethereum),
  });
  const refuse = async () => {
    throw new Error("only typed data goes through this account");
  };
  return toAccount({
    address,
    signMessage: refuse,
    signTransaction: refuse,
    signTypedData: (typed) => wallet.signTypedData(typed),
  });
};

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

  // The owner's own steps, through the injected wallet: deposit and approval, then a session key.
  fund: (pieceSizes) =>
    attempt(async () => {
      const [owner] = await window.ethereum.request({
        method: "eth_requestAccounts",
      });
      const synapse = Synapse.create({
        account: owner,
        chain: calibration,
        transport: custom(window.ethereum),
        source: "filecoin-pin",
      });
      const { costs, transaction } = await synapse.storage.prepare({
        pieceSizes: pieceSizes.map(BigInt),
      });
      const done = {
        deposit: String(costs.depositNeeded),
        approval: costs.needsFwssMaxApproval,
        sent: transaction != null,
      };
      if (transaction) await transaction.execute();
      return done;
    }),

  login: (name, seconds) =>
    attempt(async () => {
      const [owner] = await window.ethereum.request({
        method: "eth_requestAccounts",
      });
      const privateKey = generatePrivateKey();
      const wallet = createWalletClient({
        account: owner,
        chain: calibration,
        transport: custom(window.ethereum),
      });
      const expiresAt = BigInt(Math.floor(Date.now() / 1000) + seconds);
      const start = performance.now();
      await SessionKey.loginSync(wallet, {
        address: privateKeyToAccount(privateKey).address,
        expiresAt,
      });
      sessions[name] = {
        walletAddress: owner,
        sessionKey: privateKey,
        expiresAt: Number(expiresAt),
      };
      return {
        seconds: Math.round((performance.now() - start) / 1000),
        expiresAt: Number(expiresAt),
      };
    }),

  // One backup, uploaded with a session key, or with the paying account signing each step.
  upload: ({
    file,
    wrapped,
    session,
    inWorker = false,
    telemetry = false,
    copies = 2,
  }) =>
    attempt(async () => {
      configureTelemetry({ disabled: !telemetry });
      const events = [];
      const start = performance.now();
      const at = () => Math.round((performance.now() - start) / 100) / 10;
      let bytes = new Uint8Array(
        await (await fetch(`/out/${file}`)).arrayBuffer(),
      );
      let rootCid;
      if (wrapped)
        ({ carBytes: bytes, rootCid } = await createCarFromFile(
          new File([bytes], "backup"),
        ));
      const car = await CarReader.fromBytes(bytes);
      rootCid ??= (await car.getRoots())[0];
      const inner = [];
      for await (const cid of car.cids())
        if (!cid.equals(rootCid)) inner.push(cid.toString());
      const log =
        (level) =>
        (...args) =>
          level &&
          events.push({
            at: at(),
            log: level,
            text: args
              .map((a) =>
                typeof a === "string" ? a : say(a?.error ?? a?.event ?? ""),
              )
              .join(" "),
          });
      const logger = {
        debug: log(),
        info: log(),
        warn: log("warn"),
        error: log("error"),
      };
      const auth = session
        ? {
            walletAddress: sessions[session].walletAddress,
            sessionKey: sessions[session].sessionKey,
          }
        : { account: await walletAccount() };
      const progress = (type, provider) =>
        events.push({ at: at(), type, provider });
      let result;
      if (inWorker) {
        result = await new Promise((resolve, reject) => {
          const worker = new Worker(
            new URL("./upload-worker.js", import.meta.url),
            { type: "module" },
          );
          worker.onerror = (event) =>
            reject(new Error(`worker: ${event.message || "blocked"}`));
          worker.onmessage = ({ data }) => {
            if (data.event) progress(data.event.type, data.event.provider);
            else if (data.error) reject(new Error(data.error));
            else resolve(data.result);
          };
          worker.postMessage({ bytes, root: rootCid.toString(), auth, copies });
        });
      } else {
        // The key's scopes are read from the chain here, before anything is sent.
        const synapse = await initializeSynapse(
          { ...auth, chain: calibration },
          logger,
        );
        result = await executeUpload(synapse, bytes, rootCid, {
          logger,
          copies,
          onProgress: ({ type, data }) =>
            type !== "uploadProgress" &&
            progress(
              type,
              data?.providerId == null ? undefined : String(data.providerId),
            ),
        });
      }
      await flushTelemetry();
      return {
        seconds: at(),
        root: rootCid.toString(),
        inner,
        bytes: bytes.length,
        sha256: await digest(bytes),
        startedAt: Math.round(performance.timeOrigin + start),
        events,
        result: JSON.parse(
          JSON.stringify(result, (_, value) =>
            typeof value === "bigint" ? String(value) : value,
          ),
        ),
      };
    }),

  // A copy, straight from its provider.
  fetchBack: (url) =>
    attempt(async () => {
      const start = performance.now();
      const response = await fetch(url, { cache: "no-store" });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        bytes: bytes.length,
        sha256: await digest(bytes),
        ms: Math.round(performance.now() - start),
      };
    }),
};
document.title = "ready";
