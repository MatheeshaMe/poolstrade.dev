#!/usr/bin/env bash
#
# One-shot provisioning for a fresh Debian 12 / Ubuntu 24.04 box.
# Run as root on a brand-new server, once:
#
#   ssh root@YOUR_SERVER_IP 'bash -s' < deploy/bootstrap.sh
#
# Installs Docker, locks down SSH and the firewall, creates a deploy user, and
# sets up swap. It does NOT start the stack — that needs deploy/.env, which
# holds secrets and should be written on the box by hand.

set -euo pipefail

DEPLOY_USER="${DEPLOY_USER:-deploy}"

log() { printf '\n\033[1;32m==>\033[0m %s\n' "$1"; }
warn() { printf '\n\033[1;33m!!\033[0m %s\n' "$1"; }

[[ $EUID -eq 0 ]] || { echo "run as root"; exit 1; }

log "Updating packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get upgrade -y -qq
apt-get install -y -qq ca-certificates curl gnupg git ufw fail2ban htop ncdu

log "Installing Docker"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg \
    | gpg --dearmor -o /etc/apt/keyrings/docker.gpg 2>/dev/null \
    || curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
      | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

log "Creating '${DEPLOY_USER}' user"
if ! id -u "$DEPLOY_USER" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "" "$DEPLOY_USER"
fi
usermod -aG docker "$DEPLOY_USER"
# Carry root's authorized keys over so you can still get in as the new user.
if [[ -f /root/.ssh/authorized_keys ]]; then
  install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
  install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" \
    /root/.ssh/authorized_keys "/home/$DEPLOY_USER/.ssh/authorized_keys"
fi

log "Firewall: allow 22/80/443 only"
# Postgres (5432) and Hasura (8080) are deliberately absent. They publish no
# ports in compose, so they are already unreachable — this is belt and braces.
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp comment 'ssh'
ufw allow 80/tcp comment 'http (acme challenge + redirect)'
ufw allow 443/tcp comment 'https + wss'
ufw --force enable

log "Hardening SSH (key-only, no root login)"
if [[ -f /root/.ssh/authorized_keys && -s /root/.ssh/authorized_keys ]]; then
  sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
  sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
else
  warn "No SSH key found in /root/.ssh/authorized_keys — leaving password auth ON."
  warn "Add your key and re-run, or you will lock yourself out."
fi

systemctl enable --now fail2ban

log "Swap (4G)"
# Postgres will not need it in steady state, but the first PnL refresh over a
# full history is memory-hungry and an OOM kill mid-refresh is a bad time.
if ! swapon --show | grep -q .; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 >/dev/null
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-swappiness.conf
fi

log "Unattended security upgrades"
apt-get install -y -qq unattended-upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades

cat <<EOF

──────────────────────────────────────────────────────────────────────
 Bootstrap complete.

 Docker:   $(docker --version)
 Compose:  $(docker compose version --short 2>/dev/null || echo 'plugin installed')
 User:     ${DEPLOY_USER} (in docker group)
 Firewall: $(ufw status | head -1)

 Next, as ${DEPLOY_USER}:

   git clone <your-repo-url> ~/launchpad
   cd ~/launchpad/deploy
   cp .env.example .env
   nano .env                 # domain, email, and three secrets
   docker compose --env-file .env up -d --build

 Point an A record at this box BEFORE starting — Caddy requests a
 certificate on boot and DNS has to resolve for that to work.
──────────────────────────────────────────────────────────────────────
EOF
