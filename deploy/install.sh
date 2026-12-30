#!/usr/bin/env bash
# Sets up, or updates, a hashstash node on an Ubuntu server. Run as root, with the project
# already copied to /opt/hashstash (deploy.mjs does both). Safe to run again.
#
# What it leaves behind:
#   - Node.js from nodejs.org in /usr/local
#   - the node as the service "hashstash", with launch data in /var/lib/hashstash-curve-v050
#   - a local health check every minute, configured in /etc/default/hashstash
#   - nginx serving the site and passing /api/ to the node: over plain http on port 80, or
#     over https once https.sh has got the server a certificate
#   - a firewall open for ssh (22) and the site (80, 443). Miners (3333) and other nodes
#     (8443) stay shut out until `node deploy/deploy.mjs open`
set -euo pipefail

APP=/opt/hashstash
DATA=/var/lib/hashstash-curve-v050
DEFAULTS=/etc/default/hashstash
INDEX=/etc/systemd/system/hashstash.service.d/full-index.conf
MONITOR="$APP/deploy/monitor.mjs"
test -f "$APP/scripts/watch-site.mjs" || { echo "missing scripts/watch-site.mjs" >&2; exit 1; }
NODE=/usr/local/bin/node
NODE_MAJOR=24

# Everything under $APP is made readable by every user of this server. A wallet or a file
# of API keys does not belong there. deploy.mjs never uploads one; a folder copied by hand
# might carry one along.
for secret in "$APP"/wallet*.json "$APP"/{mining,vultr,venice}.txt; do
  if [ -e "$secret" ]; then
    echo "$secret holds a key and must not be on the server. Remove it and run this again." >&2
    exit 1
  fi
done

export DEBIAN_FRONTEND=noninteractive
apt-get update -y -q
apt-get install -y -q --no-install-recommends nginx ufw curl ca-certificates xz-utils

# Node.js: the newest release of this major version, checked against the published checksums.
if [ ! -x "$NODE" ] || [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]; then
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  sums=$(curl -fsSL "$base/SHASUMS256.txt")
  file=$(echo "$sums" | awk '/linux-x64\.tar\.xz$/ {print $2}')
  [ -n "$file" ] || { echo "could not find a Node.js $NODE_MAJOR build for linux-x64" >&2; exit 1; }
  curl -fsSL -o "/tmp/$file" "$base/$file"
  (cd /tmp && echo "$sums" | grep " $file\$" | sha256sum -c -)
  tar -xJf "/tmp/$file" -C /usr/local --strip-components=1 --no-same-owner
  rm -f "/tmp/$file"
fi
echo "node $("$NODE" --version)"

# Refuse an unintended network transition before touching the service or its data.
# The optional argument is the chain ID derived by the deploying checkout.
id_expected=$("$NODE" "$MONITOR" id)
if [[ ! "$id_expected" =~ ^[0-9a-f]{64}$ ]]; then
  echo "could not derive the launch ID" >&2
  exit 1
fi
if [ -n "${1:-}" ] && [ "$1" != "$id_expected" ]; then
  echo "the server and operator releases disagree on chain ID" >&2
  exit 1
fi
# The optional index drop-in duplicates ExecStart, including its data path.
# Upgrade only the stock drop-in. Never silently replace local customizations.
index_unit() {
  printf '[Service]\nExecStart=\n'
  sed -n '/^ExecStart=/s/$/ --full-index/p' "$APP/deploy/hashstash.service"
}
if [ -e "$INDEX" ] && ! cmp -s "$INDEX" <(index_unit) &&
    ! cmp -s "$INDEX" <(index_unit | sed "s|$DATA|/var/lib/hashstash-curve-v040|g"); then
  echo "custom $INDEX must match the new ExecStart and data directory" >&2
  exit 1
fi
if [ ! -f "$DATA/chain-id" ]; then
  if [ -d "$DATA" ] && [ -n "$(ls -A "$DATA")" ]; then
    echo "unmarked launch data at $DATA" >&2
    exit 1
  fi
  rules=$(ufw show added)
  if grep -Eq 'allow.*(3333|8443)' <<<"$rules"; then
    echo "old mining or peer rules still open. Run node deploy/deploy.mjs close before the first launch install." >&2
    exit 1
  fi
  # A new chain starts paused even on a previously active server. Keep peer
  # settings and back up the old file. Updates of this ledger skip this step.
  if [ -f "$DEFAULTS" ]; then
    cp -a --backup=numbered "$DEFAULTS" "$DEFAULTS.before-v050"
    sed -i -E '/^[[:space:]]*HASHSTASH_(MINING|CHECK_STRATUM|PUBLIC_STRATUM|REQUIRE_BLOCKS|WAIT_FOR_FIRST_BLOCK|MIN_HPS)[[:space:]]*=/d' "$DEFAULTS"
    cat >>"$DEFAULTS" <<'EOF'

HASHSTASH_MINING=--no-stratum
HASHSTASH_CHECK_STRATUM=paused
HASHSTASH_WAIT_FOR_FIRST_BLOCK=1
HASHSTASH_MIN_HPS=0
EOF
  fi
fi
mkdir -p "$DATA"
"$NODE" "$MONITOR" init "$DATA"

# The node runs as its own user and can write only to its data folder.
id hashstash >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin hashstash
chown hashstash:hashstash "$DATA"
chmod 750 "$DATA"
chmod 644 "$DATA/chain-id"
if [ ! -e "$DEFAULTS" ]; then
  cat >"$DEFAULTS" <<'EOF'
# systemctl restart hashstash after changing peers. The monitor reads this
# file on each run. Set an individual minimum or time limit to 0 to disable it.
# HASHSTASH_PEERS="--peer node1.example:8443 --seed seed.example"
HASHSTASH_PEERS=""
# Minimum peers defaults to 1 with peers configured, 0 for a solo node.
# HASHSTASH_MIN_PEERS=1
HASHSTASH_MAX_TIP_AGE=900
HASHSTASH_MIN_HPS=0
HASHSTASH_WAIT_FOR_FIRST_BLOCK=1
HASHSTASH_TLS_HOURS=24
# To also check the project's public pair of nodes and both mining servers:
# HASHSTASH_PEER_URL=https://45.76.33.157/
# Set HASHSTASH_CHECK_STRATUM=1 only after enabling both endpoints.
HASHSTASH_CHECK_STRATUM=paused
# On the two launch servers, set HASHSTASH_MIN_HPS above to 0. The pair
# check watches the combined rate so either server can be idle.
# Only on a separate relay that directs miners elsewhere:
# HASHSTASH_PUBLIC_STRATUM=144.202.10.107:3333
# To enable incoming mining connections set HASHSTASH_MINING="--stratum-host 0.0.0.0"
HASHSTASH_MINING=--no-stratum
EOF
fi
chown -R root:root "$APP"
# Readable by everyone, writable by root alone. An archive packed on Windows marks every
# file as writable by all, and unpacking as root keeps that, so it is set here outright.
chmod -R u=rwX,go=rX "$APP"

# Logging in is by key only. sshd keeps the first value it reads for a setting and reads
# these files in name order, so this one has to come before the server image's own
# (50-cloud-init.conf, which switches password logins on).
rm -f /etc/ssh/sshd_config.d/60-hashstash.conf
cat > /etc/ssh/sshd_config.d/00-hashstash.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
# What sshd will really use is read whole before it is searched. A search that stops at
# its first match would cut sshd off mid-answer, and with pipefail that reads as a failure
# even when the setting is right.
effective=$(sshd -T)
if ! grep -q '^passwordauthentication no$' <<<"$effective"; then
  echo "logging in by password is still possible: another file in /etc/ssh/sshd_config.d/ switches it on. Fix that and run this again." >&2
  exit 1
fi

# The site is reachable at once. Miners (3333) and other nodes (8443) are let in by a
# separate step, `node deploy/deploy.mjs open`. This controls access to this server only.
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

install -m 644 "$APP/deploy/hashstash.service" "$APP/deploy/hashstash-monitor.service" "$APP/deploy/hashstash-monitor.timer" /etc/systemd/system/
if [ -e "$INDEX" ] && ! cmp -s "$INDEX" <(index_unit); then
  index_unit > "$INDEX.new"
  mv "$INDEX.new" "$INDEX"
fi
install -D -m 644 "$APP/deploy/nginx-site.conf" /etc/nginx/snippets/hashstash-site.conf
install -m 644 "$APP/deploy/nginx.conf" /etc/nginx/sites-available/hashstash
install -m 644 "$APP/deploy/nginx-https.conf" /etc/nginx/sites-available/hashstash-https
# Over https if the server has a certificate (https.sh gets it one), over plain http if not.
if [ -e /etc/letsencrypt/live/hashstash/fullchain.pem ]; then site=hashstash-https; else site=hashstash; fi
ln -sf "/etc/nginx/sites-available/$site" /etc/nginx/sites-enabled/hashstash
rm -f /etc/nginx/sites-enabled/default
nginx -t

systemctl daemon-reload
if [[ "$(systemctl show hashstash -p ExecStart --value)" != *"--data $DATA "* ]]; then
  echo "unexpected hashstash.service data path. Check local systemd overrides." >&2
  exit 1
fi
systemctl enable hashstash >/dev/null 2>&1
systemctl restart hashstash
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx 2>/dev/null || systemctl restart nginx

# A successful HTTP response alone could belong to the old network.
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  sleep 2
  if systemctl is-active --quiet hashstash && "$NODE" "$MONITOR" preflight "$id_expected"; then
    systemctl enable --now hashstash-monitor.timer
    systemctl is-active --quiet hashstash-monitor.timer
    echo "hashstash is up. Monitor alerts: journalctl -u hashstash-monitor -p err"
    exit 0
  fi
done
echo "the node did not confirm the installed chain. See journalctl -u hashstash -n 50" >&2
exit 1
