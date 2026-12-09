#!/usr/bin/env bash
# Start or stop a throwaway Mosquitto broker for testing TouchKio's MQTT login.
#
# Usage: broker.sh start|stop|logs [workdir]
#   workdir defaults to ${TMPDIR:-/tmp}/touchkio-mqtt-test; certs and config are generated there, never in the repo.
#
# Listeners:
#   18883  mqtts, require_certificate true, use_identity_as_username true (client cert CN = touchkio-test)
#   11883  mqtt,  username "user", password "password"
# Certs in workdir/certs: ca.crt, client.crt/.key (signed by the CA), rogue.crt/.key (self-signed, must be refused).
set -euo pipefail
CMD="${1:-start}"
WORK="${2:-${TMPDIR:-/tmp}/touchkio-mqtt-test}"
NAME=touchkio-mqtt-test
IMAGE=docker.io/eclipse-mosquitto:2
export SUPPRESS_BOLTDB_WARNING=1

if docker info >/dev/null 2>&1; then RT=docker; elif command -v podman >/dev/null; then RT=podman; else
  echo "Needs docker (with access to its socket) or podman." >&2; exit 1; fi

case "$CMD" in
  stop) $RT rm -f "$NAME" >/dev/null 2>&1 || true; echo "stopped"; exit 0 ;;
  logs) exec $RT logs "$NAME" ;;
  start) ;;
  *) echo "Usage: $0 start|stop|logs [workdir]" >&2; exit 1 ;;
esac

mkdir -p "$WORK/certs" "$WORK/config"
C="$WORK/certs"
if [ ! -f "$C/client.crt" ]; then
  q() { "$@" >/dev/null 2>&1; }
  q openssl req -x509 -newkey rsa:2048 -nodes -keyout "$C/ca.key" -out "$C/ca.crt" -days 30 -subj "/CN=Test CA"
  q openssl req -newkey rsa:2048 -nodes -keyout "$C/server.key" -out "$C/server.csr" -subj "/CN=localhost"
  printf "subjectAltName=DNS:localhost,IP:127.0.0.1\n" > "$C/san.ext"
  q openssl x509 -req -in "$C/server.csr" -CA "$C/ca.crt" -CAkey "$C/ca.key" -CAcreateserial -out "$C/server.crt" -days 30 -extfile "$C/san.ext"
  q openssl req -newkey rsa:2048 -nodes -keyout "$C/client.key" -out "$C/client.csr" -subj "/CN=touchkio-test"
  q openssl x509 -req -in "$C/client.csr" -CA "$C/ca.crt" -CAkey "$C/ca.key" -CAcreateserial -out "$C/client.crt" -days 30
  q openssl req -x509 -newkey rsa:2048 -nodes -keyout "$C/rogue.key" -out "$C/rogue.crt" -days 30 -subj "/CN=rogue"
  chmod 644 "$C"/*.key   # the broker runs as a different user inside the container; test keys only
fi

cat > "$WORK/config/mosquitto.conf" <<'CONF'
per_listener_settings true
log_type all
listener 8883
cafile /mosquitto/certs/ca.crt
certfile /mosquitto/certs/server.crt
keyfile /mosquitto/certs/server.key
require_certificate true
use_identity_as_username true
allow_anonymous false
acl_file /mosquitto/config/acl
listener 1883
allow_anonymous false
password_file /mosquitto/config/passwd
CONF
printf "user touchkio-test\ntopic readwrite #\n" > "$WORK/config/acl"
$RT run --rm -v "$WORK/config:/c:Z" "$IMAGE" sh -c "rm -f /c/passwd && touch /c/passwd && mosquitto_passwd -b /c/passwd user password" >/dev/null 2>&1
chmod 644 "$WORK/config/passwd" "$WORK/config/acl"   # readable by the container's mosquitto user

$RT rm -f "$NAME" >/dev/null 2>&1 || true
$RT run -d --name "$NAME" -p 18883:8883 -p 11883:1883 \
  -v "$WORK/config:/mosquitto/config:Z" -v "$WORK/certs:/mosquitto/certs:Z" "$IMAGE" >/dev/null
sleep 3
$RT logs "$NAME" 2>&1 | grep -q "running" || { $RT logs "$NAME" 2>&1 | tail -5; exit 1; }
echo "broker running ($RT): mqtts://localhost:18883 (mTLS), mqtt://localhost:11883 (user/password)"
echo "certs: $C"
