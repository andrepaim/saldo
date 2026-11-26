import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateExamples, trainLocalClassifier } from "../src/classification-model.js";
import { assertOutsideRepository } from "./output-guard.js";
import { groupedTemporalSplit, calibrateClassifier, evaluateLearnedClassifier } from "../src/classification-calibration.js";

class SafeInputError extends Error {}

function defaultTrainingPath() {
  const candidates = [new URL("../test/data/classification-training.json", import.meta.url), new URL("../../test/data/classification-training.json", import.meta.url)];
  const selected = candidates.find((candidate) => fs.existsSync(candidate));
  if (!selected) throw new SafeInputError("Synthetic training fixture is missing. Run from the Saldo source checkout.");
  return fileURLToPath(selected);
}

export async function runTraining(args: string[]) {
  if (args.includes("--help")) {
    process.stdout.write("Usage: tsx research/train-classification.ts [--file validated-examples.json] [--out NEW_DIRECTORY] [--train-until ISO_TIME --calibration-until ISO_TIME]\nDefault: synthetic code exercise and aggregate report only. No database, network, or artifact writes. --out explicitly creates local model/calibration/report files in a new directory.\n");
    return;
  }
  const values: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index], value = args[index + 1];
    if (!["--file", "--out", "--train-until", "--calibration-until"].includes(key) || !value || value.startsWith("--") || values[key]) {
      throw new SafeInputError("Expected unique --file, --out, and paired temporal-boundary options. Use --help for syntax.");
    }
    values[key] = value;
  }
  if (values["--out"]) {
    try { assertOutsideRepository(values["--out"]); }
    catch (error) { throw new SafeInputError(error instanceof Error ? error.message : "Output must be outside the repository."); }
  }
  const file = values["--file"] ? path.resolve(values["--file"]) : defaultTrainingPath();
  let raw: unknown;
  try {
    if (fs.statSync(file).size > 10 * 1024 * 1024) throw new SafeInputError("Validated training file exceeds 10 MB.");
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SafeInputError) throw error;
    throw new SafeInputError("Could not read the explicit local JSON input. Its path and contents have not been logged.");
  }
  if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "examples") || (raw as { version?: unknown }).version !== 1
    || Object.keys(raw).some((key) => !["version", "description", "examples"].includes(key))) {
    throw new SafeInputError("Expected {version:1, description?:string, examples:[validated examples]}.");
  }
  let examples;
  try { examples = validateExamples((raw as { examples: unknown }).examples); }
  catch { throw new SafeInputError("Examples failed schema or human-review provenance validation. No values were logged."); }
  let split;
  try { split = groupedTemporalSplit(examples, { trainUntil: values["--train-until"], calibrationUntil: values["--calibration-until"] }); }
  catch { throw new SafeInputError("Invalid temporal boundaries or group provenance. No random partition was substituted."); }
  if (split.report.state === "insufficient_data") {
    process.stdout.write(`${JSON.stringify({ version: 1, state: "insufficient_data", split: split.report,
      artifactFilesWritten: false, reason: "Training, calibration, and test each need independent forward merchant groups." }, null, 2)}\n`);
    return;
  }
  let model;
  try { model = trainLocalClassifier(split.train); }
  catch { throw new SafeInputError("The training partition cannot support a valid classifier. Check class/feature diversity and approved fields."); }
  const calibration = calibrateClassifier(model, split.calibration);
  const evaluation = evaluateLearnedClassifier(model, split.test, calibration);
  const report = { version: 1, state: "completed", algorithm: model.algorithm, modelVersion: model.version,
    split: split.report, calibration: { state: calibration.state, dataKind: calibration.dataKind, productionReady: calibration.productionReady,
      fields: calibration.fields, eligibility: calibration.eligibility, options: calibration.options }, evaluation,
    artifactFilesWritten: Boolean(values["--out"]),
    warning: "Synthetic data exercises implementation only. Normalized class scores are not correctness probabilities. No unattended automation is enabled.",
  };
  if (values["--out"]) {
    const out = path.resolve(values["--out"]);
    if (fs.existsSync(out)) throw new SafeInputError("Output directory already exists. Choose a new directory; artifacts are never overwritten.");
    try {
      // New directory and exclusive files: no existing model is replaced.
      fs.mkdirSync(out);
      // Compact JSON keeps the emitted file within the model's validated byte budget.
      fs.writeFileSync(path.join(out, "model.json"), JSON.stringify(model), { flag: "wx", mode: 0o600 });
      fs.writeFileSync(path.join(out, "calibration.json"), `${JSON.stringify(calibration, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      fs.writeFileSync(path.join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    } catch { throw new SafeInputError("Could not finish writing the new artifact directory. Existing files were not overwritten; inspect the explicit destination before retrying."); }
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runTraining(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof SafeInputError ? error.message : "Training or artifact validation failed. No example values were logged."}\n`);
    process.exitCode = 1;
  });
}
