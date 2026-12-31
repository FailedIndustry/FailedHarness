// Reads what a gateway saw of a phone's TCP connections from a headers-only capture: when bytes
// left for the phone, when it acknowledged them, and what had to be sent again. Only the fields that
// needs are parsed, and no address or payload leaves this file.
import type { Delivery, Sent } from "./trace.ts";

const DEFAULT_MSS = 1_400;
/** Port scanners reach every public port; a T3 Code client is sent more than this. */
const REAL_FLOW_BYTES = 3_000;

interface Packet {
  readonly at: number;
  readonly client: string;
  readonly port: number;
  readonly fromClient: boolean;
  readonly seq: number;
  readonly ack: number;
  readonly syn: boolean;
  readonly bytes: number;
  readonly headerBytes: number;
  readonly mss: number | undefined;
  /** The sender's clock, and the clock value it last saw from the other side. */
  readonly stamps: readonly [number, number] | undefined;
  readonly sacks: ReadonlyArray<readonly [number, number]>;
}

const LINK_HEADERS: Readonly<Record<number, { readonly length: number; readonly type: number }>> = {
  1: { length: 14, type: 12 },
  113: { length: 16, type: 14 },
  276: { length: 20, type: 0 },
};
const RAW_IP = new Set([12, 101, 228, 229]);

export function readPackets(file: Buffer, serverPort: number): ReadonlyArray<Packet> {
  const magic = file.length < 24 ? 0 : file.readUInt32LE(0);
  const little = magic === 0xa1b2c3d4 || magic === 0xa1b23c4d;
  const swapped = magic === 0xd4c3b2a1 || magic === 0x4d3cb2a1;
  if (!little && !swapped) throw new Error("not a pcap file (pcapng is not supported)");
  const u32 = (at: number) => (little ? file.readUInt32LE(at) : file.readUInt32BE(at));
  const perMs = magic === 0xa1b23c4d || magic === 0x4d3cb2a1 ? 1e6 : 1e3;
  const linkType = u32(20) & 0xfffffff;
  const link = LINK_HEADERS[linkType];
  if (!link && !RAW_IP.has(linkType)) throw new Error(`unsupported pcap link type ${linkType}`);

  const packets: Array<Packet> = [];
  for (let at = 24; at + 16 <= file.length;) {
    const time = u32(at) * 1_000 + u32(at + 4) / perMs;
    const data = file.subarray(at + 16, at + 16 + u32(at + 8));
    at += 16 + data.length;
    const packet = readPacket(link ? data.subarray(link.length) : data, time, serverPort);
    if (packet) packets.push(packet);
  }
  return packets;
}

function readPacket(ip: Buffer, at: number, serverPort: number): Packet | undefined {
  if (ip.length < 20) return;
  const v6 = ip[0]! >> 4 === 6;
  const ipHeader = v6 ? 40 : (ip[0]! & 0xf) * 4;
  if (ip.length < ipHeader + 20 || (v6 ? ip[6] : ip[9]) !== 6) return;
  const ipBytes = v6 ? 40 + ip.readUInt16BE(4) : ip.readUInt16BE(2);
  const tcp = ip.subarray(ipHeader);
  const fromClient = tcp.readUInt16BE(2) === serverPort;
  if (!fromClient && tcp.readUInt16BE(0) !== serverPort) return;
  const [source, target] = v6
    ? [ip.subarray(8, 24), ip.subarray(24, 40)]
    : [ip.subarray(12, 16), ip.subarray(16, 20)];
  const tcpHeader = (tcp[12]! >> 4) * 4;
  const flags = tcp[13]!;
  let mss: number | undefined;
  let stamps: readonly [number, number] | undefined;
  const sacks: Array<readonly [number, number]> = [];
  // A short snap length can cut the options off, so every read checks what was kept.
  const options = tcp.subarray(20, tcpHeader);
  for (let index = 0; index + 1 < options.length;) {
    const kind = options[index]!;
    if (kind === 0) break;
    if (kind === 1) {
      index += 1;
      continue;
    }
    const length = options[index + 1]!;
    if (length < 2) break;
    if (kind === 2 && index + 4 <= options.length) mss = options.readUInt16BE(index + 2);
    if (kind === 8 && index + 10 <= options.length)
      stamps = [options.readUInt32BE(index + 2), options.readUInt32BE(index + 6)];
    if (kind === 5) {
      for (let block = index + 2; block + 8 <= Math.min(index + length, options.length); block += 8)
        sacks.push([options.readUInt32BE(block), options.readUInt32BE(block + 4)]);
    }
    index += length;
  }
  const syn = (flags & 2) !== 0;
  return {
    at,
    client: (fromClient ? source : target).toString("hex"),
    port: tcp.readUInt16BE(fromClient ? 0 : 2),
    fromClient,
    seq: tcp.readUInt32BE(4),
    ack: tcp.readUInt32BE(8),
    syn,
    bytes: ipBytes - ipHeader - tcpHeader + (syn || flags & 1 ? 1 : 0),
    headerBytes: ipHeader + tcpHeader,
    mss,
    stamps,
    sacks,
  };
}

interface Piece {
  readonly start: number;
  readonly end: number;
  readonly sentAt: ReadonlyArray<number>;
  readonly stamps: ReadonlyArray<number | undefined>;
}

/** One TCP connection as its sender sees it. Sequence numbers count from its first packet. */
function followFlow(packets: ReadonlyArray<Packet>) {
  const offered = packets.flatMap((packet) => packet.mss ?? []);
  const mss = offered.length > 0 ? Math.min(...offered) : DEFAULT_MSS;
  let origin: number | undefined;
  let next = 0;
  let unanswered: Array<Piece> = [];
  const sent: Array<Sent> = [];
  const deliveries: Array<Delivery> = [];
  let payload = 0;
  let headerBytes = 52;
  const offset = (seq: number) => next + ((seq - ((origin! + next) >>> 0)) | 0);
  const wireBytes = (bytes: number) => bytes + Math.ceil(bytes / mss) * headerBytes;

  /** Cuts pieces at the borders of a range and hands those inside to `inside`. */
  const within = (start: number, end: number, inside: (piece: Piece) => ReadonlyArray<Piece>) => {
    unanswered = unanswered.flatMap((piece) => {
      const from = Math.max(start, piece.start);
      const to = Math.min(end, piece.end);
      if (from >= to) return [piece];
      return [
        ...(piece.start < from ? [{ ...piece, end: from }] : []),
        ...inside({ ...piece, start: from, end: to }),
        ...(to < piece.end ? [{ ...piece, start: to }] : []),
      ];
    });
  };

  for (const packet of packets) {
    if (!packet.fromClient) {
      if (packet.bytes <= 0) continue;
      origin ??= packet.seq;
      headerBytes = packet.headerBytes;
      const start = offset(packet.seq);
      const end = start + packet.bytes;
      within(start, Math.min(end, next), (piece) => [
        {
          ...piece,
          sentAt: [...piece.sentAt, packet.at],
          stamps: [...piece.stamps, packet.stamps?.[0]],
        },
      ]);
      if (end > next) {
        unanswered.push({
          start: Math.max(start, next),
          end,
          sentAt: [packet.at],
          stamps: [packet.stamps?.[0]],
        });
        payload += end - Math.max(start, next);
        next = end;
      }
      continue;
    }
    if (origin === undefined || packet.syn) continue;
    const answered: Array<Piece> = [];
    const take = (piece: Piece) => {
      answered.push(piece);
      return [];
    };
    within(0, offset(packet.ack), take);
    for (const [start, end] of packet.sacks) within(offset(start), offset(end), take);
    if (answered.length === 0) continue;
    const bytes = answered.reduce((sum, piece) => sum + wireBytes(piece.end - piece.start), 0);
    const arrivals = answered.map((piece) => {
      // The phone echoes the stamp of the transmission that arrived, so the ones before it were
      // lost and the ones after it were not needed.
      const echoed = piece.stamps.indexOf(packet.stamps?.[1]);
      const lost = echoed < 0 ? piece.sentAt.length - 1 : echoed;
      sent.push(toSent(piece, packet.at, bytes, lost));
      return piece.sentAt[lost]!;
    });
    deliveries.push({
      at: packet.at,
      bytes,
      lastSentAt: Math.max(...arrivals),
      // The phone holds the answer to a last lone packet back, and what waited behind a repeated
      // one arrived earlier than the answer says.
      timed:
        answered.every((piece) => piece.sentAt.length === 1) &&
        (unanswered.length > 0 || bytes >= 2 * mss),
    });
  }
  for (const piece of unanswered) {
    // The last transmission may only have been under way when the capture ended.
    sent.push(toSent(piece, undefined, 0, piece.sentAt.length - 1));
  }
  return { sent, deliveries, payload };

  function toSent(
    { start, end, sentAt }: Piece,
    answeredAt: number | undefined,
    answeredWith: number,
    lost: number,
  ): Sent {
    return {
      at: sentAt,
      packets: Math.ceil((end - start) / mss),
      bytes: wireBytes(end - start),
      answeredAt,
      answeredWith,
      lost,
    };
  }
}

export interface CapturedPhone {
  readonly sent: ReadonlyArray<Sent>;
  readonly deliveries: ReadonlyArray<Delivery>;
  readonly heardAt: ReadonlyArray<number>;
  readonly seesRepeats: true;
  /** When the phone showed up under another address, as on a change from Wi-Fi to cellular. */
  readonly addressChanges: ReadonlyArray<number>;
}

export function readCapture(
  files: ReadonlyArray<Buffer>,
  options: { readonly port: number; readonly from: number; readonly to: number },
): CapturedPhone {
  const flows = new Map<string, Array<Packet>>();
  const packets = files
    .flatMap((file) => readPackets(file, options.port))
    .filter(({ at }) => at >= options.from && at < options.to)
    .toSorted((left, right) => left.at - right.at);
  for (const packet of packets) {
    const key = `${packet.client}:${packet.port}`;
    // A reused port is a new connection.
    const flow = packet.syn && packet.fromClient ? undefined : flows.get(key);
    if (flow) flow.push(packet);
    else {
      const previous = flows.get(key);
      const repeated = previous?.every(({ syn }) => syn) === true;
      if (previous && !repeated) flows.set(`${key}@${previous[0]!.at}`, previous);
      flows.set(key, previous && repeated ? [...previous, packet] : [packet]);
    }
  }
  const real = [...flows.values()]
    .map((flow) => ({ flow, ...followFlow(flow) }))
    .filter(({ payload }) => payload >= REAL_FLOW_BYTES)
    .toSorted((left, right) => left.flow[0]!.at - right.flow[0]!.at);
  return {
    sent: real.flatMap(({ sent }) => sent),
    deliveries: real
      .flatMap(({ deliveries }) => deliveries)
      .toSorted((left, right) => left.at - right.at),
    heardAt: real
      .flatMap(({ flow }) => flow.filter(({ fromClient }) => fromClient).map(({ at }) => at))
      .toSorted((left, right) => left - right),
    seesRepeats: true,
    addressChanges: real.flatMap(({ flow }, index) =>
      index > 0 && flow[0]!.client !== real[index - 1]!.flow[0]!.client ? [flow[0]!.at] : [],
    ),
  };
}
