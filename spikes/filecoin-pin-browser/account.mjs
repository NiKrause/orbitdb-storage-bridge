// The throwaway account of this spike: calibration only, test money only.
// The key is made once, kept in .env.calibration (ignored by git, readable by its
// owner alone) and never printed. Only the address and the balances are shown.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calibration } from "@filoz/synapse-sdk";
import { createPublicClient, erc20Abi, formatUnits, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const FILE = join(import.meta.dirname, ".env.calibration");
export const RPC = calibration.rpcUrls.default.http[0];

export async function readAccount() {
  const text = await readFile(FILE, "utf8").catch(() => null);
  const key = text?.match(/^CALIBRATION_THROWAWAY_KEY=(0x[0-9a-f]{64})$/m)?.[1];
  if (!key) throw new Error("No account yet: run `npm run account` first");
  return { key, account: privateKeyToAccount(key) };
}

export async function balances(address) {
  const client = createPublicClient({
    chain: calibration,
    transport: http(RPC),
  });
  if ((await client.getChainId()) !== 314159)
    throw new Error("This is not calibration");
  const [fil, usdfc] = await Promise.all([
    client.getBalance({ address }),
    client.readContract({
      abi: erc20Abi,
      address: calibration.contracts.usdfc.address,
      functionName: "balanceOf",
      args: [address],
    }),
  ]);
  return { tFIL: formatUnits(fil, 18), USDFC: formatUnits(usdfc, 18) };
}

if (import.meta.filename === process.argv[1]) {
  // "wx": never overwrites a key that is already there.
  await writeFile(FILE, `CALIBRATION_THROWAWAY_KEY=${generatePrivateKey()}\n`, {
    flag: "wx",
    mode: 0o600,
  }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const { account } = await readAccount();
  console.log(account.address, await balances(account.address));
}
