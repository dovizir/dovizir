// evidence-pdf-files.mts <file.pdf> — qa TOOLING for e2e-toman-dispute.mjs:
// prints the files embedded in a dispute's evidence PDF (records.json, the
// receipts and evidence images) as JSON [{ name, base64 }], read with the
// same parser the indexer's tests use.
//   services/indexer/node_modules/.bin/tsx ops/qa/evidence-pdf-files.mts f.pdf
import { readFileSync } from "node:fs";
import { extractEmbeddedFiles } from "../../services/indexer/src/toman-evidence-pdf.js";

const file = process.argv[2];
if (!file) throw new Error("usage: evidence-pdf-files.mts <file.pdf>");
const files = extractEmbeddedFiles(readFileSync(file)).map((f) => ({ name: f.name, base64: f.bytes.toString("base64") }));
process.stdout.write(JSON.stringify(files));
