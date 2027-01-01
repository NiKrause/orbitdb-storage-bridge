// When does cid.contact list a CID? Asked from Node, every 10 s, for at most 4 minutes.
const ask = async (cid) => {
  const response = await fetch(`https://cid.contact/cid/${cid}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return { status: response.status, providers: [] };
  const { MultihashResults = [] } = await response.json();
  const providers = MultihashResults.flatMap(({ ProviderResults = [] }) =>
    ProviderResults.flatMap(({ Provider }) => Provider?.Addrs ?? []),
  );
  return { status: response.status, providers: [...new Set(providers)] };
};

/** `since` is when the upload was confirmed on chain, in ms since the epoch. */
export async function watchIndex({ root, inner, since }) {
  const misses = [];
  while (Date.now() - since < 240_000) {
    const answer = await ask(root).catch((error) => ({
      status: error.name,
      providers: [],
    }));
    const seconds = Math.round((Date.now() - since) / 1000);
    if (answer.providers.length) {
      // Inner blocks are asked only now: a miss would be cached and spoil the answer.
      const blocks = await Promise.all(
        inner.slice(0, 5).map(async (cid) => ({
          cid,
          ...(await ask(cid).catch((error) => ({
            status: error.name,
            providers: [],
          }))),
        })),
      );
      return {
        listedAfterSeconds: seconds,
        providers: answer.providers,
        misses,
        inner: blocks,
      };
    }
    misses.push({ seconds, status: answer.status });
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  return { listedAfterSeconds: null, misses };
}
