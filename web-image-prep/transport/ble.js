/*
 * Bluetooth transport for the Flipper RPC, over Web Bluetooth (GATT).
 *
 * The Flipper's BLE "Serial" service is already in RPC mode — no
 * start_rpc_session needed. UUIDs are from the Flipper firmware
 * (serial_service.c):
 *   service      8fe5b3d5-2e7f-4a98-2a48-7acc60fe0000
 *   RX (write)   19ed82ae-ed21-4c9d-4145-228e62fe0000   phone -> flipper
 *   TX (indicate) 19ed82ae-ed21-4c9d-4145-228e61fe0000  flipper -> phone
 *   flow ctrl    19ed82ae-ed21-4c9d-4145-228e63fe0000   flipper -> phone, free-buffer size
 * (verified against a real Flipper's GATT table; value is big-endian, e.g. 00 00 04 00 = 1024)
 *
 * Flow control: the Flipper notifies how many bytes its RX buffer can still
 * accept. We must not write more than that before it drains, so each GATT
 * write waits for enough advertised room. (Endianness / exact semantics of the
 * flow-control value should be confirmed on real hardware — see README.)
 */

const SERVICE = "8fe5b3d5-2e7f-4a98-2a48-7acc60fe0000";
const CHR_RX = "19ed82ae-ed21-4c9d-4145-228e62fe0000";   // phone -> flipper (write)
const CHR_TX = "19ed82ae-ed21-4c9d-4145-228e61fe0000";   // flipper -> phone (indicate)
const CHR_FLOW = "19ed82ae-ed21-4c9d-4145-228e63fe0000"; // free RX buffer, big-endian uint32 (notify)

// Conservative GATT write size. Real ATT MTU is negotiated; 244 fits a 247-byte
// MTU (ATT overhead 3). Browsers also cap writeValueWithoutResponse payloads.
const WRITE_CHUNK = 128;

export function bleSupported() {
  return "bluetooth" in navigator;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function openBle(onStatus = () => {}) {
  if (!navigator.bluetooth) throw new Error("This browser has no Web Bluetooth.");

  onStatus("Select your Flipper (Bluetooth)…");
  const device = await navigator.bluetooth.requestDevice({
    filters: [{ namePrefix: "Flipper" }],
    optionalServices: [SERVICE],
  });

  onStatus("Connecting…");
  const gatt = await device.gatt.connect();
  const svc = await gatt.getPrimaryService(SERVICE);
  const rx = await svc.getCharacteristic(CHR_RX);
  const tx = await svc.getCharacteristic(CHR_TX);
  let flow = null;
  try { flow = await svc.getCharacteristic(CHR_FLOW); } catch { /* optional */ }

  let onDataCb = null;
  let closed = false;

  await tx.startNotifications();
  tx.addEventListener("characteristicvaluechanged", (e) => {
    const dv = e.target.value;
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    if (onDataCb) onDataCb(new Uint8Array(bytes)); // copy, buffer is reused
  });

  // Flow control. Until the first notification, assume one WRITE_CHUNK is safe.
  let freeBuffer = WRITE_CHUNK;
  let flowKnown = false;
  if (flow) {
    await flow.startNotifications();
    flow.addEventListener("characteristicvaluechanged", (e) => {
      freeBuffer = e.target.value.getUint32(0, false); // big-endian (verified on HW: 00 00 04 00 = 1024)
      flowKnown = true;
    });
    try { // seed with the current free-buffer value rather than waiting for a notification
      const v = await flow.readValue();
      freeBuffer = v.getUint32(0, false); flowKnown = true;
    } catch { /* fall back to the conservative default */ }
  }

  const writeOne = (chunk) =>
    rx.writeValueWithoutResponse ? rx.writeValueWithoutResponse(chunk) : rx.writeValue(chunk);

  const transport = {
    name: "Bluetooth",
    send: async (bytes) => {
      let off = 0;
      while (off < bytes.length && !closed) {
        // The Flipper only re-announces free space once its 1 KB RX buffer has
        // been filled to exactly 0 and drained. So fill it exactly: never wait
        // while room remains, send a smaller final chunk instead (verified on HW).
        let waited = 0;
        while (flowKnown && freeBuffer <= 0 && !closed) {
          await delay(15);
          waited += 15;
          if (waited > 10000) throw new Error("Flipper BLE flow-control stalled");
        }
        const want = Math.min(WRITE_CHUNK, bytes.length - off, flowKnown ? freeBuffer : WRITE_CHUNK);
        const chunk = bytes.subarray(off, off + want);
        await writeOne(chunk);
        if (flowKnown) freeBuffer -= want; // replenished by the next notification
        off += want;
      }
    },
    onData: (cb) => { onDataCb = cb; },
    close: async () => {
      if (closed) return;
      closed = true;
      try { await tx.stopNotifications(); } catch {}
      try { if (flow) await flow.stopNotifications(); } catch {}
      try { device.gatt.disconnect(); } catch {}
    },
  };

  return transport;
}
