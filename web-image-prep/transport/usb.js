/*
 * USB transport for the Flipper RPC, over Web Serial.
 *
 * Primary path: native navigator.serial (Chrome/Edge desktop).
 * Fallback: Google's web-serial-polyfill over WebUSB — this is the path that
 * works on Android Chrome, where navigator.serial is absent but WebUSB exists.
 * The polyfill's default CDC-ACM interface classes (control 2 / data 10) match
 * the Flipper's USB serial exactly.
 *
 * The Flipper boots into its CLI, so over USB we must send the CLI line
 * `start_rpc_session\r` to switch into RPC mode before speaking protobuf.
 */
import { serial as serialPolyfill } from "../vendor/web-serial-polyfill-1.0.15.js?v=4";

const FLIPPER_USB = { usbVendorId: 0x0483, usbProductId: 0x5740 };

export function usbSupported() {
  return ("serial" in navigator) || ("usb" in navigator);
}

export async function openUsb(onStatus = () => {}) {
  const useNative = "serial" in navigator;
  const serial = useNative ? navigator.serial : serialPolyfill;
  if (!serial) throw new Error("This browser has neither Web Serial nor WebUSB.");

  onStatus(useNative ? "Select your Flipper (USB serial)…" : "Select your Flipper (WebUSB)…");
  const port = await serial.requestPort({ filters: [FLIPPER_USB] });
  await port.open({ baudRate: 115200 }); // CDC ignores the rate; the API requires one

  const writer = port.writable.getWriter();
  const reader = port.readable.getReader();
  let onDataCb = null;
  let closed = false;

  (async function readLoop() {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length && onDataCb) onDataCb(value);
      }
    } catch { /* reader cancelled on close */ }
  })();

  const transport = {
    name: "USB",
    send: (bytes) => writer.write(bytes),
    onData: (cb) => { onDataCb = cb; },
    close: async () => {
      if (closed) return;
      closed = true;
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
      try { await writer.close(); } catch {}
      try { writer.releaseLock(); } catch {}
      try { await port.close(); } catch {}
    },
  };

  // Enter RPC mode. onDataCb is still null here, so the CLI banner/echo is
  // dropped rather than fed into the protobuf parser. The caller attaches
  // onData() (via `new FlipperRpc(...)`) only after this returns.
  onStatus("Starting RPC session…");
  await writer.write(new TextEncoder().encode("start_rpc_session\r"));
  await new Promise((r) => setTimeout(r, 400));

  return transport;
}
