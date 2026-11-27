/*
 * Flipper Zero RPC core — framing + the inbox file-drop sequence.
 *
 * Wire format (see proto-src/flipper.proto, pinned to flipperzero-protobuf
 * tag 0.25): each message is a `PB.Main` protobuf, varint-length-delimited.
 * protobuf.js gives us `Main.encodeDelimited()` / a manual delimited decoder.
 *
 * This module is transport-agnostic. It talks to a `transport` object:
 *     transport.send(uint8array) -> Promise         // bytes to the Flipper
 *     transport.onData(cb)                           // cb(uint8array) per rx chunk
 *     transport.close() -> Promise
 *     transport.name : 'USB' | 'Bluetooth'
 *
 * It uses the global `protobuf` (the vendored protobuf.js UMD build in the
 * browser; globalThis.protobuf in the Node self-test). Pass the parsed
 * vendor/flipper-proto.json object to buildMainType().
 */

function pb() {
  const p = globalThis.protobuf;
  if (!p) throw new Error("protobuf.js runtime not loaded");
  return p;
}

/** Build the PB.Main reflection type from the vendored proto JSON descriptor. */
export function buildMainType(protoJson) {
  const root = pb().Root.fromJSON(protoJson);
  return root.lookupType("PB.Main");
}

/* ─── varint helpers (length prefix) ─────────────────────────────────── */
function readVarint(buf, pos) {
  let result = 0, shift = 0, p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: result >>> 0, bytesRead: p - pos };
    shift += 7;
    if (shift > 35) throw new Error("varint too long");
  }
  return null; // incomplete
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/* CommandStatus values we care about (from flipper.proto). */
export const STATUS = {
  OK: 0,
  ERROR_STORAGE_EXIST: 6,
  ERROR_STORAGE_NOT_EXIST: 7,
};

export class FlipperRpc {
  constructor(mainType, transport) {
    this.Main = mainType;
    this.transport = transport;
    this._buf = new Uint8Array(0);
    this._pending = new Map(); // commandId -> {resolve, reject, timer}
    this._cmdId = 1; // 0 is reserved on the Flipper
    this.timeoutMs = 15000;
    transport.onData((bytes) => this._ingest(bytes));
  }

  _nextId() {
    const id = this._cmdId++;
    if (this._cmdId > 0x7fffffff) this._cmdId = 1;
    return id;
  }

  _ingest(bytes) {
    this._buf = concat(this._buf, bytes);
    let pos = 0;
    for (;;) {
      const v = readVarint(this._buf, pos);
      if (!v) break;
      const start = pos + v.bytesRead;
      const end = start + v.value;
      if (end > this._buf.length) break; // wait for more
      const slice = this._buf.subarray(start, end);
      pos = end;
      let msg = null;
      try { msg = this.Main.decode(slice); } catch { /* skip junk */ }
      if (msg) this._dispatch(msg);
    }
    this._buf = this._buf.subarray(pos);
  }

  _dispatch(msg) {
    const id = msg.commandId >>> 0;
    const waiter = this._pending.get(id);
    // A command completes on the first non-has_next message carrying its id.
    if (waiter && !msg.hasNext) {
      this._pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(msg);
    }
  }

  _await(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          reject(new Error(`Flipper did not answer RPC command ${id} in time`));
        }
      }, this.timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
    });
  }

  async _sendMsg(obj) {
    const payload = this.Main.create(obj);
    const bytes = this.Main.encodeDelimited(payload).finish();
    // encodeDelimited may hand back a view into a shared buffer; copy to be safe.
    await this.transport.send(new Uint8Array(bytes));
  }

  _checkStatus(msg, okExtra = []) {
    const s = msg.commandStatus >>> 0;
    if (s === STATUS.OK || okExtra.includes(s)) return s;
    throw new Error(`Flipper RPC error status ${s}`);
  }

  /* ── high-level storage commands ─────────────────────────────────── */

  async mkdir(path, ignoreExist = true) {
    const id = this._nextId();
    const p = this._await(id);
    await this._sendMsg({ commandId: id, hasNext: false, storageMkdirRequest: { path } });
    this._checkStatus(await p, ignoreExist ? [STATUS.ERROR_STORAGE_EXIST] : []);
  }

  async del(path, ignoreMissing = true) {
    const id = this._nextId();
    const p = this._await(id);
    await this._sendMsg({ commandId: id, hasNext: false, storageDeleteRequest: { path, recursive: false } });
    this._checkStatus(await p, ignoreMissing ? [STATUS.ERROR_STORAGE_NOT_EXIST] : []);
  }

  async rename(oldPath, newPath) {
    const id = this._nextId();
    const p = this._await(id);
    await this._sendMsg({ commandId: id, hasNext: false, storageRenameRequest: { oldPath, newPath } });
    this._checkStatus(await p);
  }

  /**
   * Write `data` (Uint8Array) to `path`, chunked. Each StorageWriteRequest
   * carries at most `chunkSize` payload bytes (<=512 per PROTOCOL.md); every
   * chunk but the last sets has_next=true, and the Flipper answers with ONE
   * status message after the final chunk.
   */
  async write(path, data, onProgress = null, chunkSize = 512) {
    const id = this._nextId();
    const p = this._await(id);
    const total = data.length;
    let off = 0;
    do {
      const chunk = data.subarray(off, off + chunkSize);
      off += chunk.length;
      const last = off >= total;
      await this._sendMsg({
        commandId: id,
        hasNext: !last,
        storageWriteRequest: { path, file: { data: chunk } },
      });
      if (onProgress) onProgress(off, total);
    } while (off < total);
    this._checkStatus(await p);
  }
}

/* ─── the frozen inbox drop sequence (PROTOCOL.md) ───────────────────── */
export const INBOX_DIR = "/ext/apps_data/flip_it/inbox";
const PARENT_DIR = "/ext/apps_data/flip_it";
const IMAGE_PATH = INBOX_DIR + "/image.bmp";
const IMAGE_TMP = IMAGE_PATH + ".tmp";
const JOB_PATH = INBOX_DIR + "/job.txt";
const JOB_TMP = JOB_PATH + ".tmp";

/** Build the single job.txt line: barcode|w|h|page|<abs image path>. */
export function buildJobLine(barcode, width, height, page) {
  return `${barcode}|${width}|${height}|${page}|${IMAGE_PATH}`;
}

/**
 * Push one image job per PROTOCOL.md:
 *   mkdir inbox -> (clear any stale trigger/payload) -> write image.bmp.tmp in
 *   chunks -> rename image.bmp.tmp->image.bmp -> write job.txt.tmp ->
 *   rename job.txt.tmp->job.txt. The image is always complete before the
 *   trigger (job.txt) ever appears.
 *
 * job = { barcode, width, height, page, bmp:Uint8Array }
 */
export async function dropJob(rpc, job, onStatus = () => {}) {
  const line = buildJobLine(job.barcode, job.width, job.height, job.page);
  if (line.length > 511) throw new Error("job.txt line exceeds 511 bytes");

  onStatus("Ensuring inbox exists…");
  await rpc.mkdir(PARENT_DIR);
  await rpc.mkdir(INBOX_DIR);

  // Clear the trigger FIRST so the Flipper can't act on a stale job mid-write,
  // then any stale payload/temp files.
  onStatus("Clearing previous job…");
  await rpc.del(JOB_PATH);
  await rpc.del(IMAGE_PATH);
  await rpc.del(JOB_TMP);
  await rpc.del(IMAGE_TMP);

  onStatus("Writing image…");
  await rpc.write(IMAGE_TMP, job.bmp, (d, t) =>
    onStatus(`Writing image… ${t ? Math.round((d / t) * 100) : 0}%`));
  onStatus("Finalizing image…");
  await rpc.rename(IMAGE_TMP, IMAGE_PATH);

  onStatus("Writing trigger…");
  const jobBytes = new TextEncoder().encode(line + "\n");
  await rpc.write(JOB_TMP, jobBytes);
  await rpc.rename(JOB_TMP, JOB_PATH);

  onStatus("Sent — watch the Flipper's Live receive screen.");
}
