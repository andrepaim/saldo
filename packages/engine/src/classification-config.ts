import fs from "node:fs";
import { localProvider, type ClassificationProvider } from "./classification-provider.js";
import { LOCAL_CLASSIFIER_LIMITS, STALE_MODEL_MESSAGE, validateLocalClassifierModel } from "./classification-model.js";
import { validateCalibrationArtifact } from "./classification-calibration.js";
import { createLearnedClassificationProvider } from "./classification-orchestration.js";
import { validationError } from "@saldo/core/errors";
import { createJevClassificationProvider, readJevCredential } from "./classification-jev.js";
import type { JevContextSource } from "./classification-jev-context.js";
import { parseJevPayloadScope } from "./classification-jev-minimize.js";
import { engineConfig } from "./config.js";

function readArtifact(file: string, label: string): unknown {
  try {
    const limit = label === "model" ? LOCAL_CLASSIFIER_LIMITS.modelBytes : 10 * 1024 * 1024;
    if (fs.statSync(file).size > limit) throw new Error("Artifact too large");
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { throw validationError(`Cannot read the configured local ${label} artifact. Use an explicit, valid JSON artifact within its size budget.`); }
}

/** Configuration is explicit and local. No training, network, registry downloads,
 * database reads, or background installation happens while loading a provider. */
export function loadClassificationProvider(settings: { modelFile?: string; calibrationFile?: string; mode?: string; jevConfigFile?: string; jevSource?: JevContextSource; jevPayloadScope?: string } = {}): ClassificationProvider {
  if (settings.mode !== undefined && settings.mode !== "local" && settings.mode !== "jev") throw validationError("Classification provider must be local or jev.");
  if (settings.mode === "jev") {
    if (!settings.jevConfigFile || !settings.jevSource) throw validationError("Jev requires explicit credential and source-context configuration.");
    const local = loadClassificationProvider({ modelFile: settings.modelFile, calibrationFile: settings.calibrationFile });
    let payloadScope;
    try { payloadScope = parseJevPayloadScope(settings.jevPayloadScope ?? engineConfig.jevPayloadScope); }
    catch { throw validationError("SALDO_JEV_PAYLOAD_SCOPE must be full or narrow."); }
    try { return createJevClassificationProvider({ local, source: settings.jevSource, apiKey: readJevCredential(settings.jevConfigFile), payloadScope }); }
    catch { throw validationError("Jev configuration is invalid. Use an owner-only credential file (chmod 600) containing one API_KEY entry."); }
  }
  if (!settings.modelFile) {
    if (settings.calibrationFile) throw validationError("A calibration artifact requires an explicitly configured model artifact.");
    return localProvider;
  }
  try {
    const model = validateLocalClassifierModel(readArtifact(settings.modelFile, "model"));
    const calibration = settings.calibrationFile ? validateCalibrationArtifact(readArtifact(settings.calibrationFile, "calibration"), model) : undefined;
    return createLearnedClassificationProvider({ model, calibration });
  } catch (error) {
    // An old model gets its specific, actionable message; nothing else is echoed.
    if (error instanceof Error && error.message.startsWith(STALE_MODEL_MESSAGE)) throw validationError(`${error.message} The app did not fall back silently.`);
    throw validationError("The configured local classifier or calibration is invalid or incompatible. The app did not fall back silently; regenerate validated artifacts.");
  }
}
