// A whole upload in a worker, which a policy in the page's <meta> tag does not cover.
import { calibration } from "@filoz/synapse-sdk";
import { initializeSynapse } from "filecoin-pin/core/synapse";
import { configureTelemetry } from "filecoin-pin/core/telemetry";
import { executeUpload } from "filecoin-pin/core/upload";
import { CID } from "multiformats/cid";

self.onmessage = async ({ data: { bytes, root, auth, copies } }) => {
  try {
    configureTelemetry({ disabled: true });
    const quiet = () => {};
    const logger = { debug: quiet, info: quiet, warn: quiet, error: quiet };
    const synapse = await initializeSynapse(
      { ...auth, chain: calibration },
      logger,
    );
    const result = await executeUpload(synapse, bytes, CID.parse(root), {
      logger,
      copies,
      onProgress: ({ type, data }) =>
        type !== "uploadProgress" &&
        self.postMessage({
          event: {
            type,
            provider:
              data?.providerId == null ? undefined : String(data.providerId),
          },
        }),
    });
    self.postMessage({
      result: JSON.parse(
        JSON.stringify(result, (_, value) =>
          typeof value === "bigint" ? String(value) : value,
        ),
      ),
    });
  } catch (error) {
    self.postMessage({ error: String(error?.message ?? error) });
  }
};
