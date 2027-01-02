"""Prints one line for each IPv4 TCP packet to or from <port> on the loopback device, as it arrives:
epoch ms, "up" (to the port) or "down", 1 for the packet that opens a connection, bytes on the wire.
Node has no packet sockets. Needs root in the network namespace.
"""

import socket
import sys
import time

PORT = int(sys.argv[1])
OUTGOING = 4
ETH_P_ALL = 3

tap = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
tap.bind(("lo", 0))
while True:
    frame, address = tap.recvfrom(128)
    at = time.time() * 1000
    # Loopback shows each packet twice: as it leaves the queue and as it arrives.
    if address[2] == OUTGOING or frame[12:14] != b"\x08\x00" or frame[23] != 6:
        continue
    tcp = 14 + (frame[14] & 15) * 4
    source, target = int.from_bytes(frame[tcp : tcp + 2]), int.from_bytes(frame[tcp + 2 : tcp + 4])
    if PORT not in (source, target):
        continue
    opens = int(frame[tcp + 13] & 0x12 == 0x02)
    size = int.from_bytes(frame[16:18])
    print(f"{at:.1f} {'up' if target == PORT else 'down'} {opens} {size}", flush=True)
