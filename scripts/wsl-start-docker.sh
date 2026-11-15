#!/usr/bin/env bash
# Starts Docker daemon inside WSL (no systemd). Run as root: wsl -u root -e bash scripts/wsl-start-docker.sh
set -e
if ! docker info >/dev/null 2>&1; then
  update-alternatives --set iptables /usr/sbin/iptables-legacy 2>/dev/null || true
  update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy 2>/dev/null || true
  pkill dockerd 2>/dev/null || true
  sleep 2
  nohup dockerd > /var/log/dockerd.log 2>&1 &
  sleep 6
fi
docker info 2>&1 | grep -E 'Server Version' || { echo 'dockerd failed'; exit 1; }
echo "Docker is ready."
