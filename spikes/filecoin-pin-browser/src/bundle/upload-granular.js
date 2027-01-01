// The same page, importing filecoin-pin's core modules one by one.
import { initializeSynapse, calibration } from "filecoin-pin/core/synapse";
import { executeUpload } from "filecoin-pin/core/upload";
import { configureTelemetry } from "filecoin-pin/core/telemetry";

window.upload = async (account, car, rootCid, logger) => {
  configureTelemetry({ disabled: true });
  const synapse = await initializeSynapse(
    { account, chain: calibration },
    logger,
  );
  return executeUpload(synapse, car, rootCid, { logger, copies: 2 });
};
