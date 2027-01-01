// What a page needs to upload one finished CAR, from filecoin-pin's browser entry.
import { initializeSynapse, executeUpload } from "filecoin-pin";
import { configureTelemetry } from "filecoin-pin/core/telemetry";
import { calibration } from "@filoz/synapse-sdk";

window.upload = async (account, car, rootCid, logger) => {
  configureTelemetry({ disabled: true });
  const synapse = await initializeSynapse(
    { account, chain: calibration },
    logger,
  );
  return executeUpload(synapse, car, rootCid, { logger, copies: 2 });
};
