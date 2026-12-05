#!/bin/bash
# One-time server setup (Ubuntu 24.04; Hetzner or DigitalOcean). Two ways to use it as startup script/user data:
#  a) paste this whole file and edit ADMIN_TOKEN (and GITHUB_TOKEN if the repo is private), or
#  b) public repo: paste only these 3 lines
#       #!/bin/bash
#       export ADMIN_TOKEN="your-long-password"
#       curl -fsSL https://raw.githubusercontent.com/grouk-eth/polymarket-bot/main/deploy/hetzner-setup.sh | bash
ADMIN_TOKEN="${ADMIN_TOKEN:-CHANGE_ME_long_password}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"

REPO="grouk-eth/polymarket-bot"
APP=/opt/paperbot/app
set -euo pipefail
exec > /var/log/paperbot-setup.log 2>&1
# strip phone "smart quotes" and spaces that sneak into pasted passwords
ADMIN_TOKEN=$(printf '%s' "$ADMIN_TOKEN" | sed "s/[“”‘’\"' ]//g")
if [ "$ADMIN_TOKEN" = "CHANGE_ME_long_password" ]; then echo "ADMIN_TOKEN not set"; exit 1; fi
export DEBIAN_FRONTEND=noninteractive

# --- packages: git, firewall, Node 22, Caddy (HTTPS) ---
apt-get update
apt-get install -y curl git ufw xz-utils gnupg debian-keyring debian-archive-keyring apt-transport-https
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y caddy

# --- app user and code ---
id paperbot >/dev/null 2>&1 || useradd -r -m -d /opt/paperbot -s /usr/sbin/nologin paperbot
if [ ! -d "$APP/.git" ]; then
  if [ -n "$GITHUB_TOKEN" ] && [ "$GITHUB_TOKEN" != "PASTE_GITHUB_READ_TOKEN" ]; then
    runuser -u paperbot -- git clone "https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git" "$APP"
  else
    runuser -u paperbot -- git clone "https://github.com/${REPO}.git" "$APP"
  fi
fi

# --- secrets live only on this server ---
install -m 600 /dev/null /etc/paperbot.env
printf 'ADMIN_TOKEN=%s\nPORT=8787\n' "$ADMIN_TOKEN" > /etc/paperbot.env

# --- bot service: starts on boot, restarts on crash ---
cat > /etc/systemd/system/paperbot.service <<EOF
[Unit]
Description=Polymarket paper bot
After=network-online.target
Wants=network-online.target

[Service]
User=paperbot
WorkingDirectory=$APP
EnvironmentFile=/etc/paperbot.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

# --- auto-update: every 5 min, pull new commits from GitHub and restart ---
cat > /usr/local/bin/paperbot-update <<EOF
#!/bin/bash
set -e
cd $APP
runuser -u paperbot -- git fetch -q origin main
if [ "\$(runuser -u paperbot -- git rev-parse HEAD)" != "\$(runuser -u paperbot -- git rev-parse origin/main)" ]; then
  runuser -u paperbot -- git reset -q --hard origin/main
  systemctl restart paperbot
  echo "\$(date -u +%FT%TZ) updated to \$(runuser -u paperbot -- git rev-parse --short HEAD)" >> /var/log/paperbot-update.log
fi
EOF
chmod 755 /usr/local/bin/paperbot-update
cat > /etc/systemd/system/paperbot-update.service <<'EOF'
[Unit]
Description=Pull paper bot updates from GitHub
[Service]
Type=oneshot
ExecStart=/usr/local/bin/paperbot-update
EOF
cat > /etc/systemd/system/paperbot-update.timer <<'EOF'
[Unit]
Description=Check for paper bot updates every 5 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF

# --- HTTPS address: https://<ip-with-dashes>.sslip.io ---
IP=$(curl -fsS http://169.254.169.254/hetzner/v1/metadata/public-ipv4 || curl -fsS https://api.ipify.org)
DOMAIN="${IP//./-}.sslip.io"
printf '%s {\n\treverse_proxy 127.0.0.1:8787\n}\n' "$DOMAIN" > /etc/caddy/Caddyfile

# --- firewall ---
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 8787/tcp
ufw --force enable

systemctl daemon-reload
systemctl enable --now paperbot paperbot-update.timer
systemctl restart caddy

printf 'Dashboard: https://%s\nFallback:  http://%s:8787\n' "$DOMAIN" "$IP" > /root/paperbot-info.txt
echo "SETUP DONE"
