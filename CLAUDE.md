# TouchKio (yuri1313 fork)

Electron kiosk app for a Home Assistant dashboard on a Raspberry Pi touch display, with an optional MQTT
integration that exposes device controls and sensors to Home Assistant via auto-discovery.

This is a fork of `leukipp/touchkio`. Releases are published from `yuri1313/touchkio`, and `install.sh` and
the in-app updater download from the fork's releases.

## Layout

- `index.js`: entry point. Startup checks (IIFE at the bottom), argument parsing, `--setup` prompts,
  `Arguments.json` read/write, chained init of the modules below.
- `js/webview.js`: windows, views, pager, widget, idle/display handling. `DIAGNOSTICS = !app.isPackaged`
  turns on the freeze watchdogs when running from source.
- `js/hardware.js`: display power and brightness, audio, keyboard (squeekboard over D-Bus), system sensors.
- `js/integration.js`: MQTT client, Home Assistant discovery, all entities.
- `html/`: in-app pages (header, navigation, pager, widget).
- `scripts/`: freeze and navigation repro scripts for the Pi (left out of the packaged app).
- `install.sh`: installer and updater (`... install.sh) update` reinstalls and restarts the service).

## Conventions

- Format with Prettier, print width 120: `npx --yes prettier@3 --check index.js js/*.js forge.config.js`.
- JSDoc on every function, in the existing style.
- CLI options are kebab-case and become snake_case keys in `ARGS` (`--mqtt-user` → `ARGS.mqtt_user`).
  A flag with no value is `null`, so check presence with `"key" in ARGS`.
- Saved defaults live in `~/.config/touchkio/Arguments.json`. CLI options override saved ones.
  `mqtt_password` is stored encrypted with a key derived from the machine id. File paths are stored as given.
- Changing the arguments resets the kiosk's theme and zoom cookies once (`app_reset: arguments`);
  the Home Assistant login is kept.
- Only add new options as optional, and keep existing users' behaviour unchanged.

## Gotchas

- `--version` and `--help` are handled first in the startup IIFE, before the `$DISPLAY` check and the
  single-instance lock. Anything placed after those checks fails over SSH or while the service runs.
- Running from source needs `DISPLAY` set. There is no X server in WSL, so start a test instance with
  `DISPLAY=:99 electron . --ozone-platform=headless --web-url=http://127.0.0.1:9`, and point
  `XDG_CONFIG_HOME` at a temp folder so the real `~/.config/touchkio` isn't touched.
  Electron leaves helper processes behind, so don't pipe its output into `grep` (the pipe never closes).
  Write it to a file and use `timeout`.
- `forge.config.js` `packagerConfig.ignore` decides what ships in the `.deb`. New top-level dev-only files
  (docs, tooling) must be added there.
- `scripts/nav-steps.txt` holds private dashboard steps. It is listed in `.git/info/exclude` and must never
  be committed. Recreate that exclude entry on a new clone.
- `/sys/firmware/devicetree/base/serial-number` ends in a NUL byte; `execSyncCommand` strips it.

## MQTT

- Options: `--mqtt-url` (`mqtt://` or `mqtts://`), `--mqtt-user`, `--mqtt-password`, `--mqtt-discovery`
  (default `homeassistant`), and for `mqtts://` only `--mqtt-ca`, `--mqtt-cert`, `--mqtt-key`.
- Neither login method is mandatory. Username and password are sent only when both are set. With a
  certificate and key, user and password are optional, and both methods can be used together.
  The TLS files are read in `readTlsFiles()` in `js/integration.js`. A certificate without a key, or an
  unreadable file, stops startup with an error naming the file.
- Topic base: `touchkio/rpi_<ID>`, where `<ID>` is the last 6 characters of the serial number (or of
  `/etc/machine-id` when there is none), upper case, letters and digits only. State is
  `<base>/<entity>/state`, commands go to `/set`, `/execute` or `/install`, the last-will message is
  `<base>/kiosk/state` = `Terminated`, and discovery is `homeassistant/<type>/rpi_<ID>/<entity>/config`.
- Test against a live broker with the `mqtt-test` skill (`.claude/skills/mqtt-test`).

## Releasing

Use the `release` skill (`.claude/skills/release`). In short: bump `version` in `package.json` (the only
place it lives), commit, tag `vX.Y.Z`, push `main` and the tag. CI (`.github/workflows/release.yml`)
builds arm64 and x64 and creates a **draft** release, which must be published on GitHub before
`install.sh` or the in-app updater can see it.

## History (fork)

- 1.6.1: release from the fork; display status fix after touch wake; freeze diagnostics (source runs only).
- 1.7.0: MQTT client-certificate (mTLS) authentication (`--mqtt-ca`, `--mqtt-cert`, `--mqtt-key`).
- 1.7.1: `--version` / `--help` work over SSH and while the kiosk is running.
