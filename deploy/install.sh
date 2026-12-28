#!/usr/bin/env bash
# Sets up, or updates, a hashstash node on an Ubuntu server. Run as root, with the project
# already copied to /opt/hashstash (deploy.mjs does both). Safe to run again.
#
# What it leaves behind:
#   - Node.js from nodejs.org in /usr/local
#   - the node as the service "hashstash", with launch data in /var/lib/hashstash-curve-v040
#   - a local health check every minute, configured in /etc/default/hashstash
#   - nginx serving the site and passing /api/ to the node: over plain http on port 80, or
#     over https once https.sh has got the server a certificate
#   - a firewall open for ssh (22) and the site (80, 443). Miners (3333) and other nodes
#     (8443) stay shut out until `node deploy/deploy.mjs open`
set -euo pipefail

APP=/opt/hashstash
DATA=/var/lib/hashstash-curve-v040
MONITOR="$APP/deploy/monitor.mjs"
test -f "$APP/scripts/watch-site.mjs" || { echo "missing scripts/watch-site.mjs" >&2; exit 1; }
NODE=/usr/local/bin/node
NODE_MAJOR=24

# Everything under $APP is made readable by every user of this server. A wallet or a file
# of API keys does not belong there. deploy.mjs never uploads one; a folder copied by hand
# might carry one along.
for secret in wallet.json mining.txt vultr.txt venice.txt; do
  if [ -e "$APP/$secret" ]; then
    echo "$APP/$secret holds a key and must not be on the server. Remove it and run this again." >&2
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
if [ ! -f "$DATA/chain-id" ]; then
  rules=$(ufw show added)
  if grep -Eq 'allow.*(3333|8443)' <<<"$rules"; then
    echo "old mining or peer rules still open. Run node deploy/deploy.mjs close before the first launch install." >&2
    exit 1
  fi
fi
mkdir -p "$DATA"
"$NODE" "$MONITOR" init "$DATA"

# The node runs as its own user and can write only to its data folder.
id hashstash >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin hashstash
chown hashstash:hashstash "$DATA"
chmod 750 "$DATA"
chmod 644 "$DATA/chain-id"
if [ ! -e /etc/default/hashstash ]; then
  cat >/etc/default/hashstash <<'EOF'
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
# HASHSTASH_CHECK_STRATUM=1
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
install -D -m 644 "$APP/deploy/nginx-site.conf" /etc/nginx/snippets/hashstash-site.conf
install -m 644 "$APP/deploy/nginx.conf" /etc/nginx/sites-available/hashstash
install -m 644 "$APP/deploy/nginx-https.conf" /etc/nginx/sites-available/hashstash-https
# Over https if the server has a certificate (https.sh gets it one), over plain http if not.
if [ -e /etc/letsencrypt/live/hashstash/fullchain.pem ]; then site=hashstash-https; else site=hashstash; fi
ln -sf "/etc/nginx/sites-available/$site" /etc/nginx/sites-enabled/hashstash
rm -f /etc/nginx/sites-enabled/default
nginx -t

systemctl daemon-reload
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
