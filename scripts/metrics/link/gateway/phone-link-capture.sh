#!/bin/sh
# Records how a phone's TCP connections behave at the gateway they end at, for
# `vp run report:link convert --pcap`. Runs until stopped.
#
#   phone-link-capture.sh <directory> [port]
#
# It keeps the first 104 bytes of each packet: the headers with their timestamps
# and first selective ACK. A packet with shorter headers also keeps up to 32
# bytes of its payload, so use it only on a port that carries TLS, where those
# bytes are encrypted.
#
# Files older than 29 days are deleted every hour, so nothing outlives 30 days.
# That stops with this script: delete the directory when you stop recording.
set -eu

directory="$1"
port="${2:-443}"
max_total_mb=2048
umask 077

prune() {
  find "$directory" -name 'phone-link-*.pcap' -mmin +41760 -delete
  # A flood of connections must not fill the disk; the oldest hours go first.
  while [ "$(du -sm "$directory" | cut -f1)" -gt "$max_total_mb" ]; do
    oldest="$(find "$directory" -name 'phone-link-*.pcap' | sort | head -n 1)"
    [ -n "$oldest" ] || break
    rm -f "$oldest"
  done
}

prune
# After the exec below, $$ is tcpdump.
while sleep 3600 && kill -0 $$; do prune; done &

exec tcpdump -i any -n -s 104 -G 3600 -U \
  -w "$directory/phone-link-%Y%m%dT%H%M%S.pcap" "tcp port $port"
