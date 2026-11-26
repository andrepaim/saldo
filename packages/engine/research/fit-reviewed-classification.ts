import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertOutsideRepository } from "./output-guard.js";
import { calibrateClassifier } from "../src/classification-calibration.js";
import { trainLocalClassifier, validateExamples } from "../src/classification-model.js";

export function fitReviewedClassifier(inputFile: string, outputDirectory: string) {
  const output = assertOutsideRepository(outputDirectory), input = path.resolve(inputFile);
  if (fs.statSync(input).size > 10 * 1024 * 1024) throw new Error("Reviewed dataset exceeds the input budget.");
  const raw = JSON.parse(fs.readFileSync(input, "utf8"));
  if (!raw || raw.version !== 1 || !Array.isArray(raw.examples)) throw new Error("Expected a version 1 reviewed-example dataset.");
  const examples = validateExamples(raw.examples);
  if (examples.some((row) => row.synthetic === true)) throw new Error("Synthetic examples cannot produce a reviewed model.");
  if (fs.existsSync(output)) throw new Error("Output directory already exists; reviewed artifacts are never overwritten.");
  const model = trainLocalClassifier(examples), calibration = calibrateClassifier(model, []);
  const report = { version: 1, state: "review_only_ready", algorithm: model.algorithm, featureVersion: model.featureVersion,
    modelVersion: model.version, examples: examples.length, independentMerchantGroups: new Set(examples.map((row) => row.merchantGroup)).size,
    categoryLabels: model.heads.category.labels.length, classificationLabels: model.heads.classification.labels.length,
    exactMerchantRules: { classification: model.exactMerchants.classification.length, category: model.exactMerchants.category.length },
    sourceCategoryRules: { classification: model.sourceCategories.classification.length, category: model.sourceCategories.category.length },
    calibration: { state: calibration.state, productionReady: calibration.productionReady }, automaticAssignmentEnabled: false,
    intendedUse: "Local review suggestions only. Future independently reviewed labels are required for temporal calibration." };
  let created = false;
  try {
    fs.mkdirSync(output, { mode: 0o700 }); created = true;
    fs.writeFileSync(path.join(output, "model.json"), JSON.stringify(model), { flag: "wx", mode: 0o600 });
    fs.writeFileSync(path.join(output, "calibration.json"), `${JSON.stringify(calibration, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.writeFileSync(path.join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (created) {
      for (const name of ["model.json", "calibration.json", "report.json"]) try { fs.unlinkSync(path.join(output, name)); } catch { /* best effort */ }
      try { fs.rmdirSync(output); } catch { /* leave only a private partial directory */ }
    }
    throw error;
  }
  return report;
}

function main(args: string[]) {
  if (args.length !== 4 || args[0] !== "--file" || args[2] !== "--out") throw new Error("Usage: tsx research/fit-reviewed-classification.ts --file examples.json --out NEW_DIRECTORY");
  process.stdout.write(`${JSON.stringify(fitReviewedClassifier(args[1], args[3]), null, 2)}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) try { main(process.argv.slice(2)); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Reviewed model fitting failed"}\n`); process.exitCode = 1; }
