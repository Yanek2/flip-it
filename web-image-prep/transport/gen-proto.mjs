/*
 * Dev-time generator: compile the vendored Flipper .proto files into a single
 * protobuf.js JSON descriptor (vendor/flipper-proto.json) that the shipped page
 * loads with protobuf.Root.fromJSON() at runtime.
 *
 * This is NOT run in the browser and NOT part of the shipped page. Run it only
 * when the pinned proto source (../proto-src/, see SOURCE.txt) is bumped:
 *
 *     npm run gen:proto
 *
 * Requires the devDependency protobufjs-cli (pbjs).
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { writeFileSync, readFileSync } from "node:fs";
import pbjs from "protobufjs-cli/pbjs.js";

const here = dirname(fileURLToPath(import.meta.url));
const protoDir = resolve(here, "..", "proto-src");
const outFile = resolve(here, "..", "vendor", "flipper-proto.json");

const entry = resolve(protoDir, "flipper.proto"); // pulls in all imports

pbjs.main(
  ["--target", "json", "--path", protoDir, entry],
  (err, output) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
    // Pretty-print and verify it parses.
    const obj = JSON.parse(output);
    writeFileSync(outFile, JSON.stringify(obj, null, 2) + "\n");
    const bytes = readFileSync(outFile).length;
    console.log(`wrote ${outFile} (${bytes} bytes)`);
    console.log(`top-level packages: ${Object.keys(obj.nested || {}).join(", ")}`);
  }
);
