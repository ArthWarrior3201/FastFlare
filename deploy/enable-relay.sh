#!/usr/bin/env bash
# Turns on the Blaze relay (a TURN server, coturn) on this FastFlare server.
# Players and hosts whose networks block direct connections then stream through this server instead.
#
#   sudo bash deploy/enable-relay.sh            (public IP is detected)
#   sudo bash deploy/enable-relay.sh 203.0.113.5
#
# Safe to run again. Also open these ports in your cloud provider's firewall (for Oracle Cloud:
# the subnet's Security List): UDP 3478, TCP 3478 and UDP 49160-49359.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root: sudo bash $0"; exit 1; }

say() { printf '\n==> %s\n' "$*"; }
PORT=3478
MIN_PORT=49160
MAX_PORT=49359

PUBLIC_IP="${1:-}"
if [ -z "$PUBLIC_IP" ]; then
  PUBLIC_IP="$(curl -fsS --max-time 10 https://api.ipify.org || curl -fsS --max-time 10 https://ifconfig.me || true)"
fi
[[ "$PUBLIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Could not detect the public IP. Run: sudo bash $0 <public-ip>"; exit 1; }
PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
[ -n "$PRIVATE_IP" ] || PRIVATE_IP="$(hostname -I | awk '{print $1}')"

# The FastFlare service's settings file.
ENVFILE="$(systemctl show fastflare -p EnvironmentFiles --value 2>/dev/null | awk '{print $1}')"
[ -n "$ENVFILE" ] || ENVFILE=/etc/fastflare.env
touch "$ENVFILE"

say "Installing the relay (coturn)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y coturn iptables iptables-persistent >/dev/null

SECRET="$(grep -E '^FF_TURN_SECRET=' "$ENVFILE" | tail -1 | cut -d= -f2- || true)"
[ -n "$SECRET" ] || SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

say "Configuring the relay for $PUBLIC_IP (private address $PRIVATE_IP)"
EXTERNAL="$PUBLIC_IP"
[ "$PRIVATE_IP" != "$PUBLIC_IP" ] && EXTERNAL="$PUBLIC_IP/$PRIVATE_IP"
cat > /etc/turnserver.conf <<CONF
# Blaze relay. Written by FastFlare deploy/enable-relay.sh; changes here are replaced when it runs again.
listening-port=$PORT
external-ip=$EXTERNAL
min-port=$MIN_PORT
max-port=$MAX_PORT
realm=fastflare
fingerprint
# Logins are short-lived and issued by the FastFlare server per session (TURN REST scheme).
use-auth-secret
static-auth-secret=$SECRET
# Limits: a game stream is a few megabits; keep abuse in check.
user-quota=4
total-quota=200
max-bps=2500000
stale-nonce=600
# Only relay to the public internet, never into this server's own networks.
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
no-cli
no-tlsv1
no-tlsv1_1
syslog
CONF
chmod 640 /etc/turnserver.conf
chown root:turnserver /etc/turnserver.conf 2>/dev/null || true
[ -f /etc/default/coturn ] && sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
systemctl enable coturn >/dev/null 2>&1 || true
systemctl restart coturn

say "Opening the relay ports in the server firewall"
add_rule() { iptables -C INPUT "$@" 2>/dev/null || iptables -I INPUT 1 "$@"; }
add_rule -p udp --dport $PORT -j ACCEPT
add_rule -p tcp --dport $PORT -j ACCEPT
add_rule -p udp --dport $MIN_PORT:$MAX_PORT -j ACCEPT
netfilter-persistent save >/dev/null 2>&1 || true
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow $PORT/udp >/dev/null; ufw allow $PORT/tcp >/dev/null; ufw allow $MIN_PORT:$MAX_PORT/udp >/dev/null
fi

say "Telling FastFlare about the relay"
sed -i '/^FF_TURN_SECRET=/d; /^FF_TURN_URLS=/d' "$ENVFILE"
{
  echo "FF_TURN_SECRET=$SECRET"
  echo "FF_TURN_URLS=turn:$PUBLIC_IP:$PORT?transport=udp,turn:$PUBLIC_IP:$PORT?transport=tcp"
} >> "$ENVFILE"
systemctl restart fastflare

sleep 2
if systemctl is-active --quiet coturn; then
  say "Relay is running on $PUBLIC_IP:$PORT"
else
  echo "The relay did not start. See: sudo journalctl -u coturn -n 50"; exit 1
fi
cat <<NOTE

Last step (only once): open these ports in your cloud firewall.
  Oracle Cloud: Networking > Virtual cloud networks > your VCN > Subnet > Security List > Add Ingress Rules
    Source 0.0.0.0/0, UDP, destination port 3478
    Source 0.0.0.0/0, TCP, destination port 3478
    Source 0.0.0.0/0, UDP, destination port range 49160-49359
NOTE
