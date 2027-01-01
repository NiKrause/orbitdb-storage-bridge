// For comparison: the raw Synapse SDK, without filecoin-pin.
import { Synapse, calibration } from "@filoz/synapse-sdk";

window.upload = async (account, car) => {
  const synapse = Synapse.create({
    account,
    chain: calibration,
    source: "spike",
  });
  return synapse.storage.upload(car, { copies: 2 });
};
