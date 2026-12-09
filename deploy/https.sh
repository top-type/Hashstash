#!/usr/bin/env bash
# Gets the site a certificate, so that it is served over https. Run as root on a server that
# install.sh has set up, with the address the site is reached at (`node deploy/deploy.mjs
# https` does that):
#
#   bash /opt/hashstash/deploy/https.sh 203.0.113.5
#
# The certificate is Let's Encrypt's and is for the address itself, so the server needs no
# domain name. Running this accepts Let's Encrypt's subscriber agreement
# (https://letsencrypt.org/repository/) and opens an account with them that has no email
# address, and another on their test server for the trial renewal at the end. Safe to run
# again: a certificate that is still good is kept.
#
# What it leaves behind:
#   - Certbot, from its snap: the one Ubuntu packages cannot ask for an address's certificate
#   - the certificate under /etc/letsencrypt/live/hashstash
#   - nginx serving the site over https on port 443. Port 80 sends browsers there and
#     answers Let's Encrypt
#
# A certificate for an address lasts six days. Certbot gets the next one when half of that
# is left: it looks twice a day, by a timer of its own, and has nginx read the new one. If
# that fails until the six days are over, browsers warn about the site until it works again.
#   certbot certificates           how long the present one lasts
#   certbot renew --dry-run        tries a renewal and changes nothing
set -euo pipefail

ADDRESS="${1:-}"
CERTBOT=/snap/bin/certbot
CHALLENGES=/var/www/hashstash-acme # nginx serves /.well-known/acme-challenge/ from here

if [ -z "$ADDRESS" ]; then
  echo "give the address the site is reached at, as in: bash $0 203.0.113.5" >&2
  exit 1
fi
if [ ! -e /etc/nginx/sites-available/hashstash-https ]; then
  echo "this server is not set up yet: run install.sh first" >&2
  exit 1
fi

if ! command -v snap >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y -q
  apt-get install -y -q snapd
  snap wait system seed.loaded
fi
snap install --classic certbot
"$CERTBOT" --version

mkdir -p "$CHALLENGES"
# Let's Encrypt gives a certificate for an address on its short-lived profile only. The
# name is Certbot's own for it and for its folder; a new address under that name replaces
# the old one's certificate.
"$CERTBOT" certonly --non-interactive --agree-tos --register-unsafely-without-email \
  --webroot --webroot-path "$CHALLENGES" \
  --ip-address "$ADDRESS" --preferred-profile shortlived \
  --cert-name hashstash --keep-until-expiring --renew-with-new-domains \
  --deploy-hook "systemctl reload nginx"

# install.sh makes the same choice whenever it runs: with a certificate, the https site.
ln -sf /etc/nginx/sites-available/hashstash-https /etc/nginx/sites-enabled/hashstash
nginx -t
systemctl reload nginx

# A renewal is tried at once, on Let's Encrypt's test server and without changing the
# certificate, through to nginx being told: one that cannot work is better known now than
# in three days. (Left to itself Certbot waits up to eight minutes before a renewal that
# nobody is watching, to spread the load; this one is being watched.)
if ! "$CERTBOT" renew --dry-run --run-deploy-hooks --no-random-sleep-on-renew --cert-name hashstash; then
  echo "the site has its certificate, but the trial renewal above failed. Renewing has to work within three days: find out why, then try 'certbot renew --dry-run' again." >&2
  exit 1
fi

echo
echo "the site is at https://$ADDRESS/"
