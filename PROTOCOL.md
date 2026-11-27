# flip it: Live receive inbox protocol (v1, frozen)

A browser (or any RPC client) pushes one image job to the Flipper over the
storage RPC. The app, running its **Live receive** menu item, flashes it to the
IR ESL tag. No SD-card step, no reboot.

## Inbox
Directory: `/ext/apps_data/flip_it/inbox/` (the app creates it).
Only these two final names are ever acted on:

| File | Role |
|---|---|
| `image.bmp` | payload |
| `job.txt` | trigger + metadata, written LAST |

## Payload: `image.bmp`
Uncompressed Windows BMP, `BM` header, **1 bpp** (black/white) or **2 bpp**
(two stacked 1-bit planes: black/white then red/yellow, as the existing
TagTinker BMP path expects). Rows padded to 4 bytes; bottom-up or top-down both
accepted. Dimensions must equal the width/height in `job.txt` and fit the tag
profile (max 800 px wide).

## Trigger: `job.txt`
One ASCII line, optional trailing newline, max 511 bytes:

    <barcode>|<width>|<height>|<page>|/ext/apps_data/flip_it/inbox/image.bmp

- `barcode`: 17-char tag barcode (identifies the tag; PLID derived from it).
- `width`, `height`: pixels (decimal). `page`: tag image page, normally `1` (the standard image page; a `0` is treated as `1` by the Flipper).
- last field: absolute path of the payload; always the inbox `image.bmp`.

(This is the existing web-job line format, parsed by the same code.)

## Fully-written signal (browser side must follow)
1. Write `image.bmp.tmp`, then rename to `image.bmp`.
2. Only after that, write `job.txt.tmp`, then rename to `job.txt`.

The Flipper ignores `*.tmp`. It acts only when `job.txt` exists, so the image
is always complete before the trigger appears. Do not write a new job until
the previous one is gone.

## Flipper behaviour
Polls every ~250 ms (`storage_common_stat`). On `job.txt`: reads and deletes
it, then **holds** the job: the Flipper vibrates and shows
`Image received <barcode>`, and nothing is transmitted yet. The user aims the
Flipper at the tag and presses **OK** to flash it (**Back** or **Discard**
drops the held image). On OK the image is also copied to
`dropped/live_<barcode>.bmp` so it appears under *Saved tags -> Saved images*,
then flashed via the normal Transmit path, then `image.bmp` is deleted and the
screen shows `Flashed <barcode>` or `Error: <reason>`, and the app keeps
listening until Back is pressed. After flashing, the screen offers **OK = flip again** (re-sends the same image to the same tag) or **Done**. A newer `job.txt` replaces a held job.
`job.txt` without `image.bmp`, or an unparsable line, is deleted and reported
as an error. The manual SD-card route is unchanged.
