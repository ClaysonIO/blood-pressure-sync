# How the BP5250 communicates

Bluetooth Low Energy, using Omron's own memory-reading protocol rather than the standard blood pressure service. This app is written from the facts documented by these projects:

- [omblepy](https://github.com/userx14/omblepy): framing, pairing, record layout and clock writes, tested on sibling models with the same memory layout (HEM-7150T, HEM-7155T).
- [esphome-omron](https://github.com/dzikus/esphome-omron): a memory map for HEM-7151T.
- [open-pressure](https://github.com/scolastico/open-pressure): the same map for HEM-7151T-Z, checked against Omron Connect's own library with synthetic data.

**Not yet confirmed on a physical BP5250 with this app.**

## Channels

Service `ecbe3980-c9a2-11e1-b1bd-0002a5d5c51b`, advertised name `BLEsmart_…`. One unlock characteristic (`b305b680…`), four for sending and four for receiving. Messages are split into 16-byte pieces, piece N on channel N. UUIDs are in `js/protocol.js`.

## Session

| Step | Unlock channel | Reply |
| --- | --- | --- |
| Enter key programming (pairing mode only) | `02` + 16 zero bytes | `82 00` |
| Store a key | `00` + 16-byte key | `80 00` |
| Unlock, every session | `01` + key | `81 00` |

Subscribing to the first receive channel makes the phone bond; until that finishes, key programming is refused, so it is retried.

After unlocking: START, any number of READ or WRITE, END.

Frame: `length, command (2), address (2), count, data…, 00, xor`. The XOR of a whole frame is zero.

| Command | Request | Reply |
| --- | --- | --- |
| START | `0000` | `8000` |
| READ | `0100` | `8100` |
| WRITE | `01C0` | `81C0` |
| END | `0F00` | `8F00` |

## Memory

| Address | Content |
| --- | --- |
| `0x0010`, 16 bytes | Index: byte 0 next slot, byte 1 bit 6 memory full, bytes 4–5 unsent count |
| `0x003C`, 16 bytes | Clock: bytes 8–13 year−2000, month, day, hour, minute, second; byte 14 sum of bytes 0–13 |
| `0x0098`, 80 × 16 bytes | Readings, as a ring |

Changes are written to a second address for the same block: index `0x0054`, clock `0x0080`.

## Reading (16 bytes, little-endian)

| Bytes | Content |
| --- | --- |
| 0 | Systolic − 25 |
| 1, 2 | Diastolic, pulse |
| 3 | Year − 2000 (low 6 bits) |
| 4–5 | Hour (bits 0–4), day (5–9), month (10–13), irregular heartbeat (14), movement (15) |
| 6–7 | Second (0–5), minute (6–11) |
| 10–11 | Sequence number |
| 14 | Sum of bytes 0–13 |
