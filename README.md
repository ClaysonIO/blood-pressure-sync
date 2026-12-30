# BP Sync

A web app that replaces Omron Connect for one monitor: the **Omron Silver BP5250** (HEM-7151T-Z). It reads the monitor over Bluetooth and stores every reading in a GitHub repository you choose. Opening it shows your long-term history: a chart, averages and every reading. There is no server: the page talks to the monitor and to `api.github.com`, nothing else.

## Using it

Needs Chrome on Android, or Chrome or Edge on a computer with Bluetooth. Safari and Firefox do not support Web Bluetooth.

1. Open the page and install it from Chrome's menu if you like.
2. Hold the monitor's Bluetooth button for 3 to 5 seconds until `P` flashes, tap **Pair monitor**, then **Find monitor**, and pick the device starting with `BLEsmart`.
3. Open Settings, paste a GitHub token and pick a repository. The app reads the history already there. Use a [fine-grained token](https://github.com/settings/personal-access-tokens/new?name=BP+Sync&contents=write) limited to one **private** repository, with Contents set to read and write.

While the page is open it keeps listening and saves new readings by itself. Chrome forgets Bluetooth devices when a page closes, so on later visits tap **Connect** and pick the monitor. Enabling `chrome://flags/#enable-web-bluetooth-new-permissions-backend` is meant to remove that step.

## Without GitHub

GitHub is optional. Readings are always stored on the phone first, and the chart, averages and list work from that copy. Connect GitHub later and everything collected so far is uploaded. Until then the phone holds the only copy apart from the monitor's own last 80, so clearing Chrome's data for the site deletes it.

## What is stored on GitHub

`data/blood pressure/<year>.jsonl`, one reading per line, oldest first:

```json
{"date":"2026-12-30T08:15:00","systolic":127,"diastolic":81,"pulse":66,"irregularHeartbeat":false,"movement":false,"sequence":13,"device":"Omron BP5250","syncedAt":"2026-12-30T13:15:40.120Z","raw":"66514215..."}
```

- `date` is the monitor's own clock, which has no time zone. It is `null` if the clock was not set, and the reading then goes in the year it was synced.
- `raw` is the monitor's 16-byte record. It identifies a reading, so nothing is stored twice, and it keeps fields that are not decoded yet.
- Lines already in a file are never changed or removed.
- An existing folder is reused whatever its capitals, such as `data/Blood Pressure`.

The chart reads every `.jsonl` file in that folder, including ones from other tools. Lines may use `date`, `dateTime` or `timestamp`, `systolic` or `sys`, `diastolic` or `dia`, and `pulse`, `heartRate` or `bpm`. A reading with the same values in the same minute counts once. Chart colours are the `--systolic`, `--diastolic` and `--pulse` variables at the top of `styles.css`.

The token, pairing key and readings are kept in the browser's local storage. Every page on the same web address can read that storage, which is why the token should reach only one repository.

## What it writes to the monitor

- The pairing key, when you pair.
- The clock, only when you tap **Set time**.
- The "not yet transferred" counter, only if you turn that on in Settings.

## Development

No build step. `npm start` serves the folder, `npm test` runs the unit tests, `npm run test:browser` runs the app in Chromium against a simulated monitor and GitHub. The protocol is described in [docs/protocol.md](docs/protocol.md).

Every push to `main` runs the unit tests and then publishes the app with GitHub Actions (`.github/workflows/deploy.yml`). In Settings > Pages the source must be **GitHub Actions**.
