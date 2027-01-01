import * as Piece from "@filoz/synapse-core/piece";

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ pieceCid: (await Piece.calculate(data)).toString() });
  } catch (error) {
    self.postMessage({ error: String(error?.message ?? error) });
  }
};
