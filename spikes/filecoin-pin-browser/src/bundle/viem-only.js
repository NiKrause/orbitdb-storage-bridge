// For comparison: viem alone, which the Aleph driver brings along anyway.
import { createPublicClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

window.viem = (key, url) => [
  privateKeyToAccount(key),
  createPublicClient({ transport: http(url) }),
];
