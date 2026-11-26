/** Paired local hybrid baseline on Jev's frozen merchant splits and redactions. */
import fs from "node:fs";
import { trainLocalClassifier, predictLocalClassifier, validateExamples } from "../src/classification-model.js";

const [file, manifestFile] = process.argv.slice(2);
if (!file || !manifestFile || process.argv.length !== 4) throw new Error("Pass explicit private baseline input and frozen manifest files.");
const rows = validateExamples(JSON.parse(fs.readFileSync(file, "utf8")).examples);
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const development = new Set<string>(manifest.partitionIds.development);
const ratio = (n: number, d: number) => d ? Math.round(n / d * 10000) / 10000 : null;
const results = Object.entries(manifest.partitionIds as Record<string, string[]>).map(([partition, ids]) => {
  const observations = rows.filter((row) => ids.includes(row.id)).map((target) => {
    const training = rows.filter((row) => development.has(row.id) && row.merchantGroup !== target.merchantGroup);
    const model = trainLocalClassifier(training, { trainedAt: "2099-01-01T00:00:00.000Z" });
    return { target, prediction: predictLocalClassifier(model, target.features) };
  });
  return { partition, examples: observations.length, fields: Object.fromEntries((["classification", "category"] as const).map((field) => {
    const predicted = observations.filter((row) => row.prediction[field].label !== null);
    const correct = predicted.filter((row) => row.prediction[field].label === row.target.decision[field]);
    const top3 = observations.filter((row) => Object.entries(row.prediction[field].scores).sort((a, b) => b[1] - a[1]).slice(0, 3).some(([label]) => label === row.target.decision[field]));
    return [field, { coverage: ratio(predicted.length, observations.length), accuracy: ratio(correct.length, observations.length),
      precisionWhenPredicted: ratio(correct.length, predicted.length), top3Accuracy: ratio(top3.length, observations.length) }];
  })) };
});
process.stdout.write(`${JSON.stringify({ algorithm: "hybrid-exact-naive-bayes", aggregateOnly: true, results }, null, 2)}\n`);
