/*
 * Self-test for the Flipper RPC core — no hardware, no browser.
 *
 *   cd web-image-prep && npm test          (or: node transport/rpc.selftest.mjs)
 *
 * It proves:
 *   1. Varint-delimited PB.Main framing round-trips (encodeDelimited -> the
 *      exact byte stream the Flipper reads -> manual delimited decode).
 *   2. A StorageWriteRequest survives encode -> decode field-for-field.
 *   3. dropJob() emits EXACTLY the PROTOCOL.md sequence against a mock Flipper:
 *      mkdir x2 -> clear stale -> chunked write of image.bmp.tmp -> rename to
 *      image.bmp -> write job.txt.tmp -> rename to job.txt, image strictly
 *      before the trigger, every chunk <=512 payload bytes, and the reassembled
 *      image bytes and job.txt line are byte-identical to the input.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import protobuf from "protobufjs";

// rpc.js reads globalThis.protobuf (the browser loads the vendored UMD build).
globalThis.protobuf = protobuf;

const { buildMainType, FlipperRpc, dropJob, buildJobLine, STATUS, INBOX_DIR } =
  await import("./rpc.js");

const here = dirname(fileURLToPath(import.meta.url));
const protoJson = JSON.parse(readFileSync(resolve(here, "..", "vendor", "flipper-proto.json"), "utf8"));
const Main = buildMainType(protoJson);

let failures = 0;
function assert(cond, msg) {
  if (cond) { console.log("  ok  " + msg); }
  else { console.error("  FAIL " + msg); failures++; }
}

/* ── 1 + 2: framing + StorageWriteRequest round-trip ──────────────────── */
console.log("framing round-trip:");
{
  const original = {
    commandId: 7,
    hasNext: true,
    storageWriteRequest: {
      path: "/ext/apps_data/flip_it/inbox/image.bmp.tmp",
      file: { data: new Uint8Array([0x42, 0x4d, 0x00, 0xff, 0x7f]) },
    },
  };
  const delimited = Main.encodeDelimited(Main.create(original)).finish();

  // Manually strip the varint length prefix exactly like FlipperRpc._ingest.
  let len = 0, shift = 0, p = 0;
  for (;;) { const b = delimited[p++]; len |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
  assert(len === delimited.length - p, `length prefix matches body (${len} bytes)`);

  const decoded = Main.decode(delimited.subarray(p));
  assert(decoded.commandId === 7, "commandId preserved");
  assert(decoded.hasNext === true, "hasNext preserved");
  assert(decoded.storageWriteRequest.path === original.storageWriteRequest.path, "write path preserved");
  assert(
    Buffer.compare(Buffer.from(decoded.storageWriteRequest.file.data), Buffer.from(original.storageWriteRequest.file.data)) === 0,
    "write payload bytes preserved",
  );
}

/* ── 3: full dropJob sequence against a mock Flipper ──────────────────── */
console.log("dropJob sequence against mock Flipper:");

// Mock transport: decodes each delimited Main it receives, logs the request,
// and — mimicking the real firmware — answers OK once per command, only after
// the final (has_next=false) message of that command.
class MockFlipper {
  constructor() {
    this.requests = [];
    this._dataCb = null;
    this._buf = Buffer.alloc(0);
  }
  onData(cb) { this._dataCb = cb; }
  async close() {}
  send(bytes) {
    this._buf = Buffer.concat([this._buf, Buffer.from(bytes)]);
    for (;;) {
      let len = 0, shift = 0, p = 0, complete = false;
      while (p < this._buf.length) {
        const b = this._buf[p++]; len |= (b & 0x7f) << shift;
        if (!(b & 0x80)) { complete = true; break; } shift += 7;
      }
      if (!complete || this._buf.length < p + len) break;
      const body = this._buf.subarray(p, p + len);
      this._buf = this._buf.subarray(p + len);
      const msg = Main.decode(body);
      this.requests.push(msg);
      if (!msg.hasNext) this._respond(msg.commandId);
    }
    return Promise.resolve();
  }
  _respond(commandId) {
    const resp = Main.encodeDelimited(Main.create({ commandId, commandStatus: STATUS.OK, empty: {} })).finish();
    queueMicrotask(() => this._dataCb && this._dataCb(new Uint8Array(resp)));
  }
}

const mock = new MockFlipper();
const rpc = new FlipperRpc(Main, mock);

// A payload bigger than one 512-byte chunk to exercise chunking + has_next.
const bmp = new Uint8Array(1300);
for (let i = 0; i < bmp.length; i++) bmp[i] = (i * 31 + 7) & 0xff;
const job = { barcode: "A1234567890123456", width: 296, height: 128, page: 0, bmp };

await dropJob(rpc, job, () => {});

// Collapse requests into (op, detail) descriptors.
const ops = mock.requests.map((m) => {
  if (m.storageMkdirRequest) return { op: "mkdir", path: m.storageMkdirRequest.path };
  if (m.storageDeleteRequest) return { op: "del", path: m.storageDeleteRequest.path };
  if (m.storageRenameRequest) return { op: "rename", from: m.storageRenameRequest.oldPath, to: m.storageRenameRequest.newPath };
  if (m.storageWriteRequest) return { op: "write", path: m.storageWriteRequest.path, id: m.commandId, hasNext: m.hasNext, data: m.storageWriteRequest.file.data };
  return { op: "?" };
});

const IMG = INBOX_DIR + "/image.bmp";
const JOB = INBOX_DIR + "/job.txt";

// Ordering: image write/rename must all precede the job.txt trigger write.
const firstJobWrite = ops.findIndex((o) => o.op === "write" && o.path === JOB + ".tmp");
const imgRenameIdx = ops.findIndex((o) => o.op === "rename" && o.to === IMG);
const jobRenameIdx = ops.findIndex((o) => o.op === "rename" && o.to === JOB);
assert(imgRenameIdx >= 0, "image.bmp.tmp renamed to image.bmp");
assert(jobRenameIdx >= 0, "job.txt.tmp renamed to job.txt");
assert(imgRenameIdx < firstJobWrite, "image renamed BEFORE job.txt is written");
assert(firstJobWrite < jobRenameIdx, "job.txt written before its own rename (trigger is last)");

// mkdir inbox present.
assert(ops.some((o) => o.op === "mkdir" && o.path === INBOX_DIR), "mkdir inbox dir");

// Stale trigger cleared before any write.
const firstWrite = ops.findIndex((o) => o.op === "write");
const jobDelIdx = ops.findIndex((o) => o.op === "del" && o.path === JOB);
assert(jobDelIdx >= 0 && jobDelIdx < firstWrite, "stale job.txt deleted before writing");

// Image chunking: all image writes share one commandId, <=512 payload bytes,
// has_next=false only on the last, and reassemble to the original bytes.
const imgWrites = ops.filter((o) => o.op === "write" && o.path === IMG + ".tmp");
assert(imgWrites.length === Math.ceil(bmp.length / 512), `image split into ${imgWrites.length} chunks (expected ${Math.ceil(bmp.length / 512)})`);
assert(imgWrites.every((w) => w.id === imgWrites[0].id), "all image chunks share one commandId");
assert(imgWrites.every((w) => w.data.length <= 512), "every image chunk <=512 payload bytes");
assert(imgWrites.slice(0, -1).every((w) => w.hasNext === true) && imgWrites[imgWrites.length - 1].hasNext === false, "has_next set on all but the last image chunk");
const reassembled = Buffer.concat(imgWrites.map((w) => Buffer.from(w.data)));
assert(Buffer.compare(reassembled, Buffer.from(bmp)) === 0, "reassembled image bytes identical to input");

// job.txt content.
const jobWrite = ops.find((o) => o.op === "write" && o.path === JOB + ".tmp");
const jobText = Buffer.from(jobWrite.data).toString("utf8").replace(/\n$/, "");
const expected = buildJobLine(job.barcode, job.width, job.height, job.page);
assert(jobText === expected, `job.txt line correct: "${jobText}"`);
assert(jobText.split("|").length === 5 && jobText.endsWith(IMG), "job.txt is barcode|w|h|page|<inbox image.bmp>");

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
