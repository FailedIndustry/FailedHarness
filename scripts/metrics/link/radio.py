#!/usr/bin/env python3
"""A radio link between this network namespace and the one of process <pid>, as a TUN device pair.

  radio.py <pid> <profile>

netem delays and drops packets one by one. A phone's radio does neither: it sleeps and has to wake,
asks before it sends, cuts packets into blocks, resends lost blocks itself and delivers in order, so
its loss arrives as delay that grows with a packet's size and holds up what comes after. SIGUSR1 puts
the radio to sleep; SIGTERM prints what crossed the link and exits.
"""

import fcntl
import heapq
import json
import os
import random
import selectors
import signal
import struct
import subprocess
import sys
import time

# Beam changes every 15 s and their typical gaps and shares: arXiv 2612.00709. One in five ends in a
# radio link failure, and about half of the other handovers fail. The gaps are medians there, spread
# here by an assumed factor. Loss during a change (28%) and blocks resent on the uplink (14.5%): the
# abstract of doi 10.1145/3788086.
BEAMS = {
    "every": 15.0,
    "kinds": [(0.2, 1.848), (0.38, 1.168), (0.42, 0.389)],
    "loss": 0.28,
}
# 3G and LTE wake-up times and tails: Huang et al., MobiSys 2012. Everything without a source is an
# assumption; `check` in decision.ts compares a 30 KB download with published times.
# one-way ms, bits/s up and down, idle s before sleep, wake ms, ms to get an uplink grant, bytes per
# block, share of blocks lost up and down, ms to resend a block, resends before the packet is lost
PROFILES = {
    "lan": dict(delay=0.5, up=1e9, down=1e9, tail=1e9, wake=0, grant=0, block=1500, bler=(0, 0), resend=1, tries=1),
    "3g": dict(delay=75, up=128e3, down=400e3, tail=5, wake=2000, grant=40, block=160, bler=(0.1, 0.1), resend=90, tries=8),
    "lte-weak": dict(delay=30, up=256e3, down=2e6, tail=11, wake=260, grant=20, block=100, bler=(0.15, 0.1), resend=16, tries=6),
    "satellite-phone": dict(delay=90, up=100e3, down=1.5e6, tail=11, wake=500, grant=190, block=100, bler=(0.145, 0.05), resend=200, tries=4, beams=BEAMS),
    "satellite-phone-trees": dict(delay=90, up=100e3, down=1.5e6, tail=11, wake=500, grant=190, block=100, bler=(0.145, 0.05), resend=200, tries=4, beams=BEAMS, sky=(12, 25)),
    "satellite-dish": dict(delay=20, up=1e7, down=1e8, tail=1e9, wake=0, grant=0, block=1500, bler=(0.005, 0.005), resend=20, tries=0, beams={"every": 15.0, "kinds": [(1.0, 0.08)], "loss": 0.3}),
    "satellite-high-orbit": dict(delay=300, up=1e6, down=1e7, tail=1e9, wake=0, grant=0, block=1500, bler=(0.005, 0.005), resend=600, tries=0),
}
# How long a phone keeps a packet it cannot send.
DISCARD_S = 1.5
MTU = 1340

TUNSETIFF, IFF_TUN, IFF_NO_PI = 0x400454CA, 1, 0x1000


def open_tun(address, peer):
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", b"radio", IFF_TUN | IFF_NO_PI))
    run = lambda *args: subprocess.run(["ip", *args], check=True)
    run("addr", "add", address, "peer", peer, "dev", "radio")
    run("link", "set", "radio", "mtu", str(MTU), "txqueuelen", "1000", "up")
    return fd


class Outages:
    """The moments the radio carries nothing, made up as time goes on."""

    def __init__(self, profile, start):
        self.profile, self.made, self.until = profile, [], start
        beams = profile.get("beams")
        self.next_beam = start + random.uniform(0, beams["every"]) if beams else float("inf")
        sky = profile.get("sky")
        self.next_sky = start + random.uniform(0, sky[0]) if sky else float("inf")

    def extend(self, to):
        while min(self.next_beam, self.next_sky) <= to:
            if self.next_beam <= self.next_sky:
                beams = self.profile["beams"]
                pick, at = random.random(), self.next_beam
                for share, gap in beams["kinds"]:
                    if pick < share:
                        break
                    pick -= share
                self.made.append((at, at + gap * random.lognormvariate(0, 0.35), beams["loss"]))
                self.next_beam += beams["every"]
            else:
                opened, shut = self.profile["sky"]
                gap = shut * random.uniform(0.7, 1.3)
                self.made.append((self.next_sky, self.next_sky + gap, 1.0))
                self.next_sky += gap + opened * random.uniform(0.7, 1.3)

    def covering(self, start, end):
        """The first outage that touches this span."""
        self.extend(end + 1)
        return next((o for o in self.made[-12:] if o[0] < end and o[1] > start), None)


class Radio:
    def __init__(self, profile):
        self.profile = profile
        self.outages = Outages(profile, time.monotonic())
        self.awake_until = 0.0

    def ready(self, now, uplink):
        """When the radio can carry a packet that is handed to it now."""
        if now < self.awake_until:
            return now
        return now + self.profile["wake"] / 1000


class Direction:
    def __init__(self, radio, uplink):
        p = radio.profile
        self.radio, self.uplink = radio, uplink
        self.rate = p["up" if uplink else "down"]
        self.bler = p["bler"][0 if uplink else 1]
        self.free_at = self.last_arrival = 0.0
        self.packets = self.bytes = self.lost = 0

    def send(self, size, now):
        """When this packet arrives, or None when the radio loses it."""
        p, radio = self.radio.profile, self.radio
        self.packets += 1
        self.bytes += size
        start = max(radio.ready(now, self.uplink), self.free_at)
        if self.uplink and self.free_at <= now:
            start += p["grant"] / 1000
        took = size * 8 / self.rate
        while outage := radio.outages.covering(start, start + took):
            if random.random() < outage[2] and (outage[2] < 1 or outage[1] - now > DISCARD_S):
                self.lost += 1
                return None
            start = outage[1]
        self.free_at = start + took
        radio.awake_until = max(radio.awake_until, self.free_at + p["tail"])
        blocks = -(-size // p["block"])
        worst = 0
        for _ in range(blocks):
            tries = 0
            while random.random() < self.bler:
                tries += 1
                if tries > p["tries"]:
                    self.lost += 1
                    return None
            worst = max(worst, tries)
        arrival = self.free_at + (worst * p["resend"] + p["delay"]) / 1000
        # The radio hands packets over in the order they were sent.
        self.last_arrival = max(self.last_arrival, arrival)
        return self.last_arrival


def main():
    pid, profile = int(sys.argv[1]), PROFILES[sys.argv[2]]
    far = open_tun("10.99.0.1", "10.99.0.2")
    home = os.open("/proc/self/ns/net", os.O_RDONLY)
    os.setns(os.open(f"/proc/{pid}/ns/net", os.O_RDONLY), os.CLONE_NEWNET)
    near = open_tun("10.99.0.2", "10.99.0.1")
    os.setns(home, os.CLONE_NEWNET)
    radio = Radio(profile)
    up, down = Direction(radio, True), Direction(radio, False)
    pending, order = [], 0
    stopped = []

    def sleep_radio(*_):
        radio.awake_until = 0.0

    signal.signal(signal.SIGUSR1, sleep_radio)
    signal.signal(signal.SIGTERM, lambda *_: stopped.append(True))
    selector = selectors.DefaultSelector()
    selector.register(near, selectors.EVENT_READ, (near, up, far))
    selector.register(far, selectors.EVENT_READ, (far, down, near))
    print("ready", flush=True)
    while not stopped:
        now = time.monotonic()
        while pending and pending[0][0] <= now:
            _, _, target, packet = heapq.heappop(pending)
            os.write(target, packet)
        wait = pending[0][0] - now if pending else 0.2
        for key, _ in selector.select(max(0, min(wait, 0.2))):
            source, direction, target = key.data
            try:
                packet = os.read(source, 65535)
            except BlockingIOError:
                continue
            if packet[0] >> 4 != 4:
                continue
            arrival = direction.send(len(packet), time.monotonic())
            if arrival is not None:
                order += 1
                heapq.heappush(pending, (arrival, order, target, packet))
    show = lambda d: dict(packets=d.packets, bytes=d.bytes, lost=d.lost)
    print(json.dumps(dict(up=show(up), down=show(down))), flush=True)


main()
