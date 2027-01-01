# BP Sync

A web app that keeps your blood pressure history. It reads an **Omron Silver BP5250** (HEM-7151T-Z) over Bluetooth in place of Omron Connect, takes readings from any other device by hand or from a file, and can store everything in a GitHub repository you choose.

There is no server and no account. Readings stay on your phone, and the only outside address the page talks to is `api.github.com`, if you connect GitHub.

**Open it:** https://www.clayson.io/blood-pressure-sync/

This is a personal record, not a medical device. The dashed lines at 130 and 80 follow the [American Heart Association's categories](https://www.heart.org/en/health-topics/high-blood-pressure/understanding-blood-pressure-readings).

- [Getting started](#getting-started)
- [Everyday use](#everyday-use)
- [The files](#the-files)
- [Where your data lives](#where-your-data-lives)
- [Troubleshooting](#troubleshooting)
- [Adding another monitor](#adding-another-monitor)
- [Development](#development)

## Getting started

Bluetooth needs Chrome on Android, or Chrome or Edge on a computer. Safari and Firefox do not support Web Bluetooth, but the chart, typed readings, files and GitHub still work there.

1. Open the page. To keep it on your home screen, choose **Add to Home screen** in Chrome's menu.
2. Bring in readings in any of these ways:
   - **BP5250:** hold the monitor's Bluetooth button for 3 to 5 seconds until `P` flashes. Tap **Pair monitor**, then **Find monitor**, and pick the device starting with `BLEsmart`.
   - **Any other device:** tap **Add by hand** and type the numbers.
   - **A file:** tap **Import file** and choose one or more [JSONL files](#the-files).
3. GitHub is optional. To back up there, open Settings, paste a token and pick a repository. Use a [fine-grained token](https://github.com/settings/personal-access-tokens/new?name=BP+Sync&contents=write) limited to one **private** repository, with Contents set to read and write.

## Everyday use

**Syncing the BP5250.** Take a reading or press the monitor's Bluetooth button, open the page and tap **Connect**. While the page is open it keeps listening and picks up new readings by itself. A message at the bottom shows each sync and whether it worked. If the monitor's clock is wrong, a **Set time** button appears.

**The chart.** Choose 1 month, 3 months, 1 year or everything. Dots are readings, lines are averages, and the latest reading is labelled. Touch the chart to see one reading, or use the arrow keys.

**The ranges.** **Ranges** above the chart switches to one chart of both numbers, diastolic across and systolic up, over the categories of the [2025 AHA/ACC guideline](https://professional.heart.org/en/science-news/2025-high-blood-pressure-guideline/top-things-to-know). They are the same for all adults. Press play to watch the readings in order, or drag the slider. The line follows the average of the last 10 readings, and the table counts how many fall in each range.

**Adding a reading by hand.** Tap **Add** next to the latest reading. Pulse is optional. The source starts as `Manual`. Choose one or several, or type a new one such as `Doctor`; it is offered again next time. **Undo** is available for a few seconds, before the reading is uploaded. After that, correct a mistake by editing the file on GitHub.

**Import and export.** Both are in Settings under **Your data**. Export saves every reading as one JSONL file. Import skips readings that are already there, so importing the same file twice is safe.

## The files

JSONL is plain text with one JSON object per line. On GitHub, readings go to `data/blood pressure/<year>.jsonl`, oldest first. An exported file has the same format.

```json
{"date":"2026-12-30T08:15:00","systolic":127,"diastolic":81,"pulse":66,"irregularHeartbeat":false,"movement":false,"sequence":13,"source":["Omron BP5250"],"syncedAt":"2026-12-30T13:15:40.120Z","raw":"66514215..."}
{"date":"2026-12-30T14:30:00","systolic":122,"diastolic":77,"pulse":null,"source":["Doctor"],"syncedAt":"2026-12-30T19:31:02.004Z"}
```

| Field | Meaning |
| --- | --- |
| `date` | Local clock time of the reading, without a time zone. `null` if the monitor's clock was not set; the reading then goes in the year it was synced. |
| `systolic`, `diastolic`, `pulse` | The numbers. `pulse` can be `null`. |
| `source` | A list saying where the reading came from: `Omron BP5250` for synced readings, `Manual` or your own names for typed ones, `Imported` for imported lines that name no source. |
| `irregularHeartbeat`, `movement` | What the monitor flagged. Left out when unknown. |
| `sequence`, `raw` | The monitor's own counter and 16-byte record. `raw` identifies a reading and keeps fields that are not decoded yet. |
| `syncedAt` | When the app received the reading, in UTC. |

**Files from other tools.** The app reads every `.jsonl` file in that folder, and imports the same format. Lines may use `date`, `dateTime`, `datetime` or `timestamp`; `systolic` or `sys`; `diastolic` or `dia`; and `pulse`, `heartRate` or `bpm`. `source` can be one name or a list. The smallest useful line is:

```json
{"date":"2026-11-01T08:00","sys":119,"dia":75}
```

**Rules the app follows.** Lines already in a file are never changed or removed. A reading with the same values in the same minute counts once. An existing folder is reused whatever its capitals, such as `data/Blood Pressure`.

## Where your data lives

Readings are always stored in the browser first, and everything works from that copy. Connect GitHub later and everything collected so far is uploaded. Without GitHub, the browser holds the only full copy, because the monitor keeps just its last 80 readings. Clearing Chrome's data for the site deletes it, so export a file now and then.

The GitHub token and pairing key are kept in the browser too. Every page on the same web address can read that storage, which is why the token should reach only one repository.

The app writes three things to the monitor: the pairing key when you pair, the clock when you tap **Set time**, and the "not yet transferred" counter if you turn that on in Settings.

## Troubleshooting

- **It asks which monitor to use every time.** Chrome forgets Bluetooth devices when a page closes. Enabling `chrome://flags/#enable-web-bluetooth-new-permissions-backend` is meant to remove that step.
- **Pairing does not finish.** Make sure `P` is flashing, then try again. If it still fails, remove the monitor in Android's Bluetooth settings first.
- **GitHub sync fails.** The token has expired, does not include the repository, or lacks write access to Contents.
- **Anything else.** Settings > More options > **Copy connection log** gives the details to put in an issue. The log can contain readings, so look through it before posting.

## Adding another monitor

You don't need code to use another device: type readings in or import a file. To sync one over Bluetooth, first find out what it speaks. Connect with an app such as nRF Connect and look at its services.

| What you see | What it means |
| --- | --- |
| `ecbe3980-…` or `0000fe4a-…`, with the `db5b55e0-…` channels | Omron's memory protocol, as here. Usually a matter of a different memory map. |
| `00001810-…` | The standard Bluetooth Blood Pressure service. It needs a new, much simpler driver. |
| Anything else | A private protocol. Search for an existing open-source driver before starting. |

### Another Omron with the same protocol

[omblepy](https://github.com/userx14/omblepy) and [esphome-omron](https://github.com/dzikus/esphome-omron) list memory maps for many models. In `js/protocol.js` change:

1. `SOURCE`, the name stored with each reading.
2. `RECORDS_START`, `RECORD_SIZE`, `SLOTS`, and the `INDEX_…` and `CLOCK_…` addresses.
3. `parseRecord`, `parseIndex` and `parseClock`, if the bits are laid out differently. Monitors for two users keep a separate block of readings and a separate index for each.

Then update the model check in `runSession` (`js/monitor.js`). It allows writing only to a model whose layout is known. Leave it closed until reading works and you have compared the clock block with a trusted source, because a wrong write can damage the monitor's settings. [docs/protocol.md](docs/protocol.md) explains the messages and memory.

### A different protocol

`js/app.js` reaches the monitor only through `js/monitor.js`, so a driver is a module with the same exports:

| Export | Job |
| --- | --- |
| `isSupported()` | Whether this browser has Bluetooth. |
| `chooseMonitor()` | Opens the browser's device picker and returns the device. List every service you use in `optionalServices`, or Chrome blocks it. |
| `rememberedMonitor(id)`, `waitForAdvertisement(device, ms, signal)` | Finding the monitor again. Both can be reused as they are. |
| `runSession(device, options)` | One conversation: connect, read, disconnect. |
| `PairingNeeded` | The error to throw when the monitor no longer accepts this phone. |

`runSession` calls `onConnected()`, then `onProgress(i, total)` while reading, then `onRecords(records)` once with the new readings. When `pair` is true it also calls `onPaired()`. It returns `{ clock, clockSet, writeError }`, where `clock` is `{ date, offset }` with the offset in seconds, or `null` if the device has no clock to read.

A record needs `date` (`YYYY-MM-DDTHH:MM:SS`, local), `systolic` and `diastolic`. Add `pulse` and anything else you can decode. Set `raw` if the device gives each reading unique bytes, and `source` if the driver covers several models.

For a standard `00001810-…` device, subscribe to the Blood Pressure Measurement characteristic (`00002a35-…`) and decode each message into a record. Many of these send readings only right after a measurement.

The app uses one driver at a time. To offer several, have `chooseMonitor` list the filters of each and `runSession` pick the driver from the services it finds.

### Before opening a pull request

- Extend `tests/fake-monitor.js` or add a simulated monitor beside it, and test decoding against known bytes.
- Add new files to the `FILES` list in `sw.js` and change `CACHE`, so the app still opens offline.
- Update the pairing instructions in `render()` in `js/app.js`.
- Say which model you tried it on. Do not post real readings, serial numbers or Bluetooth addresses.

## Development

No build step and no dependencies.

| Command | What it does |
| --- | --- |
| `npm start` | Serves the folder on port 8080. Bluetooth works on `localhost` or `https`. |
| `npm test` | Unit tests. |
| `npm run test:browser` | Runs the app in Chromium against a simulated monitor and GitHub. Needs Playwright. |

| File | Holds |
| --- | --- |
| `js/app.js` | The screens and the sync loop |
| `js/monitor.js`, `js/protocol.js` | Bluetooth, and the monitor's messages and memory |
| `js/history.js` | Reading files, merging, averages and the blood pressure categories |
| `js/chart.js`, `js/zones.js` | The chart over time; the animated ranges chart |
| `js/github.js`, `js/store.js` | Storage on GitHub and in the browser |

Chart colours are the `--systolic`, `--diastolic` and `--pulse` variables at the top of `styles.css`, and range colours are `--normal` to `--severe`.

Every push to `main` runs the unit tests and then publishes the app with GitHub Actions (`.github/workflows/deploy.yml`). In Settings > Pages the source must be **GitHub Actions**.
