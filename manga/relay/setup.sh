#!/bin/bash
set -e
mkdir -p /opt/manga-relay
cd /opt/manga-relay
[ -f .token ] || openssl rand -hex 16 > .token
chmod 600 .token
TOKEN=$(cat .token)

cat > /etc/systemd/system/manga-relay.service <<EOF
[Unit]
Description=manga search relay
After=network.target

[Service]
Environment=RELAY_TOKEN=$TOKEN
Environment=RELAY_PORT=8080
ExecStart=/usr/bin/python3 /opt/manga-relay/relay.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable manga-relay >/dev/null 2>&1
systemctl restart manga-relay
sleep 1
echo "active: $(systemctl is-active manga-relay)"
curl -s -m 5 http://127.0.0.1:8787/ping; echo
echo "TOKEN=$TOKEN"
