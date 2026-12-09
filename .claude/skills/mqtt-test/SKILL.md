---
name: mqtt-test
description: Test TouchKio's MQTT login (username/password and client-certificate mTLS) and the --setup MQTT prompts against a throwaway Mosquitto broker in docker or podman. Use after changing js/integration.js connection code, the MQTT options, or the --setup prompts in index.js.
---

# Testing TouchKio's MQTT connection

These scripts drive the real code: `connect.js` runs `init()` from `js/integration.js` with electron and the
hardware module stubbed, and `setup-prompts.js` runs `promptArgs()` from `index.js` with scripted answers.
The full Electron app isn't needed, which matters on machines with no display (WSL).

## Prepare

```bash
npx --yes yarn@1 install --frozen-lockfile    # once per clone; node_modules is gitignored
S=.claude/skills/mqtt-test
$S/broker.sh start                            # prints the cert folder, e.g. /tmp/touchkio-mqtt-test/certs
C=${TMPDIR:-/tmp}/touchkio-mqtt-test/certs
```

`broker.sh` needs docker (with socket access) or podman, and `openssl`. It generates a CA, server, client
(`CN=touchkio-test`) and a self-signed "rogue" certificate in the work folder, never in the repo.

## Connection cases

```bash
t() { echo "== $1"; node $S/connect.js "$2" 2>&1 | grep -E "RESULT|OPTIONS|Connecting|Please|Failed|Ignoring"; }
M=mqtts://localhost:18883; P=mqtt://localhost:11883
t "mTLS only"            "{\"mqtt_url\":\"$M\",\"mqtt_ca\":\"$C/ca.crt\",\"mqtt_cert\":\"$C/client.crt\",\"mqtt_key\":\"$C/client.key\"}"
t "mTLS, empty user/pw"  "{\"mqtt_url\":\"$M\",\"mqtt_ca\":\"$C/ca.crt\",\"mqtt_cert\":\"$C/client.crt\",\"mqtt_key\":\"$C/client.key\",\"mqtt_user\":\"\",\"mqtt_password\":null}"
t "mTLS + user/pw"       "{\"mqtt_url\":\"$M\",\"mqtt_ca\":\"$C/ca.crt\",\"mqtt_cert\":\"$C/client.crt\",\"mqtt_key\":\"$C/client.key\",\"mqtt_user\":\"user\",\"mqtt_password\":\"password\"}"
t "no client cert"       "{\"mqtt_url\":\"$M\",\"mqtt_ca\":\"$C/ca.crt\"}"
t "rogue cert"           "{\"mqtt_url\":\"$M\",\"mqtt_ca\":\"$C/ca.crt\",\"mqtt_cert\":\"$C/rogue.crt\",\"mqtt_key\":\"$C/rogue.key\"}"
t "cert without key"     "{\"mqtt_url\":\"$M\",\"mqtt_cert\":\"$C/client.crt\"}"
t "missing file"         "{\"mqtt_url\":\"$M\",\"mqtt_cert\":\"$C/nope.crt\",\"mqtt_key\":\"$C/client.key\"}"
t "certs on mqtt://"     "{\"mqtt_url\":\"$P\",\"mqtt_cert\":\"$C/client.crt\",\"mqtt_key\":\"$C/client.key\",\"mqtt_user\":\"user\",\"mqtt_password\":\"password\"}"
t "legacy user/pw"       "{\"mqtt_url\":\"$P\",\"mqtt_user\":\"user\",\"mqtt_password\":\"password\"}"
t "legacy wrong pw"      "{\"mqtt_url\":\"$P\",\"mqtt_user\":\"user\",\"mqtt_password\":\"bad\"}"
$S/broker.sh logs 2>&1 | grep "New client connected" | tail -5   # u'touchkio-test' = identity taken from the cert
```

Expected: the first three and the two `mqtt://` successes print `RESULT connected publish=ok`; mTLS-only
and empty user/pw show `username=undefined password=undefined` (no empty credentials sent); no cert is
refused with "certificate required", rogue with "unknown ca"; cert without key and missing file print
`RESULT init-aborted quit=true` with a clear error; certs on `mqtt://` log "Ignoring ..."; wrong password
gives "Not authorized".

## --setup prompts

```bash
p() { echo "== $1"; DISPLAY=:0 node $S/setup-prompts.js "$2"; }
p "legacy mqtt://"        '["","","","","","y","mqtt://h:1883","u","p","",""]'
p "mqtts, cert, no user"  '["","","","","","y","mqtts://h:8883","/c/ca.crt","/c/c.crt","/c/c.key","","",""]'
p "mqtts, cert + user/pw" '["","","","","","y","mqtts://h:8883","","/c/c.crt","/c/c.key","u","p","",""]'
p "mqtts, no cert"        '["","","","","","y","mqtts://h:8883","","","","","",""]'
p "no mqtt"               '["","","","","","n",""]'
```

The `mqtt://` and "no mqtt" flows must keep the original questions and defaults (user `user`, password
`password`). With a certificate and key, user and password show `(optional)` and blanks are not saved.

## Clean up

```bash
$S/broker.sh stop
```
