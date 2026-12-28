// A sealed blob is not a CAR, so it has to be wrapped first.
import { initializeSynapse, calibration } from "filecoin-pin/core/synapse";
import { executeUpload } from "filecoin-pin/core/upload";
import { configureTelemetry } from "filecoin-pin/core/telemetry";
import { createCarFromFile } from "filecoin-pin/core/unixfs";

window.upload = async (account, sealed, logger) => {
  configureTelemetry({ disabled: true });
  const synapse = await initializeSynapse(
    { account, chain: calibration },
    logger,
  );
  const { carBytes, rootCid } = await createCarFromFile(
    new File([sealed], "sealed"),
  );
  return executeUpload(synapse, carBytes, rootCid, { logger, copies: 2 });
};
