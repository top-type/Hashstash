#!/usr/bin/env bash
# Sets up, or updates, a hashstash node on an Ubuntu server. Run as root, with the project
# already copied to /opt/hashstash (deploy.mjs does both). Safe to run again.
#
# What it leaves behind:
#   - Node.js from nodejs.org in /usr/local
#   - the node as the service "hashstash", running as its own user, data in /var/lib/hashstash
#   - nginx serving the site and passing /api/ to the node: over plain http on port 80, or
#     over https once https.sh has got the server a certificate
#   - a firewall open for ssh (22) and the site (80, 443). Miners (3333) and other nodes
#     (8443) stay shut out until `node deploy/deploy.mjs open`
set -euo pipefail

APP=/opt/hashstash
DATA=/var/lib/hashstash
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
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" != "$NODE_MAJOR" ]; then
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  sums=$(curl -fsSL "$base/SHASUMS256.txt")
  file=$(echo "$sums" | awk '/linux-x64\.tar\.xz$/ {print $2}')
  [ -n "$file" ] || { echo "could not find a Node.js $NODE_MAJOR build for linux-x64" >&2; exit 1; }
  curl -fsSL -o "/tmp/$file" "$base/$file"
  (cd /tmp && echo "$sums" | grep " $file\$" | sha256sum -c -)
  tar -xJf "/tmp/$file" -C /usr/local --strip-components=1 --no-same-owner
  rm -f "/tmp/$file"
fi
echo "node $(node --version)"

# The node runs as its own user and can write only to its data folder.
id hashstash >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin hashstash
mkdir -p "$DATA"
chown hashstash:hashstash "$DATA"
chmod 750 "$DATA"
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
# separate step, `node deploy/deploy.mjs open`: until then nobody can mine a block here,
# so the chain starts when its operator says so and not when a stranger finds the port.
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

install -m 644 "$APP/deploy/hashstash.service" /etc/systemd/system/hashstash.service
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

# Give the node a moment to start, then ask it. Nothing here cuts a command's output short
# (see the note at the sshd check): the answers are taken whole and shortened afterwards.
answer=""
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  sleep 2
  if answer=$(curl -fsS -m 5 http://127.0.0.1:8442/status 2>/dev/null); then break; fi
done
systemctl --no-pager --lines=0 status hashstash 2>&1 | sed -n '1,5p' || true
if [ -z "$answer" ]; then
  echo "the node is not answering; see: journalctl -u hashstash -n 50" >&2
  exit 1
fi
echo "${answer:0:300}"
echo
echo "hashstash is up."
