#!/usr/bin/env python3
"""Hands each UDP packet a phone sends to the T3 server behind this gateway, and returns its answer.

  device-packet-relay.py <udp port> <server origin, such as http://127.0.0.1:3774>

It cannot read the packets. The web proxy beside it hands out their key, but sealed to each phone. The
proxy must set the header "x-t3-device-packets: 1" on what it forwards, which tells the server that
packets get through this way. See docs/operations/06_phone-gateway.md.
"""

import http.client
import queue
import socket
import sys
import threading
import urllib.parse

VERSION = 1
SMALLEST = 58
LARGEST = 1200
# A stranger's flood fills this queue and is dropped, instead of filling the server.
WAITING = 64
WORKERS = 8


def forward(udp, origin, packets):
    connection = None
    while True:
        packet, phone = packets.get()
        # The server closes an idle connection, which only the next request finds out.
        for attempt in range(2):
            try:
                if connection is None:
                    connection = http.client.HTTPConnection(origin.hostname, origin.port, timeout=20)
                headers = {"content-type": "application/octet-stream"}
                connection.request("POST", "/api/device/packet", packet, headers)
                response = connection.getresponse()
                answer = response.read()
                if response.status == 200 and answer:
                    udp.sendto(answer, phone)
                break
            except (OSError, http.client.HTTPException):
                if connection is not None:
                    connection.close()
                connection = None


def main():
    port, origin = int(sys.argv[1]), urllib.parse.urlsplit(sys.argv[2])
    udp = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
    udp.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    udp.bind(("::", port))
    packets = queue.Queue(WAITING)
    for _ in range(WORKERS):
        threading.Thread(target=forward, args=(udp, origin, packets), daemon=True).start()
    while True:
        try:
            packet, phone = udp.recvfrom(LARGEST + 1)
        except OSError:
            continue
        if SMALLEST <= len(packet) <= LARGEST and packet[0] == VERSION:
            try:
                packets.put_nowait((packet, phone))
            except queue.Full:
                pass


main()
