# flip it — browser → Flipper transport

Sends a prepared tag image straight to the Flipper from the phone browser, with
**no SD card**, following the frozen inbox contract in `../../PROTOCOL.md`.

## Files
- `rpc.js` — Flipper RPC core: varint-length-delimited `PB.Main` framing, and
  `dropJob()` which performs the exact PROTOCOL.md sequence. Transport-agnostic.
- `usb.js` — Web Serial (native `navigator.serial`), falling back to the vendored
  `web-serial-polyfill` over WebUSB (the Android-Chrome path). Sends
  `start_rpc_session\r` to leave the CLI before speaking protobuf.
- `ble.js` — Web Bluetooth over the Flipper BLE serial service (already in RPC
  mode). Honours the flow-control characteristic.
- `gen-proto.mjs` — dev-only: compiles `../proto-src/*.proto` into
  `../vendor/flipper-proto.json`.
- `rpc.selftest.mjs` — Node self-test (mock port), proves the framing + sequence.

## Protobuf provenance
`../proto-src/` holds the Flipper `.proto` files vendored verbatim from
`flipperdevices/flipperzero-protobuf` **commit `1c84fa4`, tag `0.25`** (see
`../proto-src/SOURCE.txt`). The shipped page loads the pinned, pre-compiled
`../vendor/flipper-proto.json` at runtime — no build step, no runtime CDN.

## Send sequence (matches PROTOCOL.md)
`mkdir /ext/apps_data/flip_it` → `mkdir …/inbox` → delete any stale
`job.txt` / `image.bmp` / `*.tmp` → **write `image.bmp.tmp`** in ≤512-byte
chunks (`has_next` on all but the last) → **rename → `image.bmp`** → **write
`job.txt.tmp`** (`barcode|w|h|page|/ext/apps_data/flip_it/inbox/image.bmp`) →
**rename → `job.txt`** (the trigger, written last).

## Commands
```
cd web-image-prep
npm install        # devDeps only (protobufjs, protobufjs-cli) — not shipped
npm run gen:proto  # regenerate vendor/flipper-proto.json after bumping the pin
npm test           # run the RPC framing + sequence self-test (no hardware)
```

## Can only be verified on real hardware (phone + Flipper + a real ESL tag)
1. USB-C: `navigator.serial`/WebUSB port pick, `start_rpc_session` handshake,
   and a full file drop over CDC.
2. Bluetooth: GATT service/characteristic UUIDs, TX notifications, and the
   **flow-control value semantics/endianness** in `ble.js` (currently read
   little-endian) — confirm the Flipper accepts a chunked write without overrun.
3. The Flipper's **Live receive** screen actually flashing a scanned tag.
4. Android-Chrome camera scan of a real ESL barcode (symbology/length) filling
   the 17-char field via `BarcodeDetector`, and the ZXing fallback path.
