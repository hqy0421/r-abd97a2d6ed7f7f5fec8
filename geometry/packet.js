export const KNOT_SIZE = 7;
export const SAMPLE_SIZE = 4;
export const QUALITIES = Object.freeze({ draft: 4, press: 16, loupe: 40 });

export function resolution(quality) {
  if (!Object.hasOwn(QUALITIES, quality)) {
    throw new RangeError('Unknown sampling grade');
  }
  return QUALITIES[quality];
}

export function encodePlate(layer) {
  const count = layer.strokes.reduce((n, stroke) => n + stroke.knots.length, 0);
  const coords = new Float64Array(count * KNOT_SIZE);
  const stops = new Uint32Array(layer.strokes.length + 1);
  const paths = [];
  let cursor = 0;
  for (const stroke of layer.strokes) {
    const index = paths.length;
    stops[index] = cursor;
    for (const knot of stroke.knots) {
      const pos = cursor++ * KNOT_SIZE;
      coords[pos] = knot.x;
      coords[pos + 1] = knot.y;
      coords[pos + 2] = knot.inX;
      coords[pos + 3] = knot.inY;
      coords[pos + 4] = knot.outX;
      coords[pos + 5] = knot.outY;
      coords[pos + 6] = knot.pressure;
    }
    paths.push({ id: stroke.id, closed: stroke.closed, width: stroke.width });
  }
  stops[paths.length] = cursor;
  return { layerId: layer.id, ink: layer.ink, paths, coords, stops };
}

export function validatePacket(packet) {
  if (!(packet.coords instanceof Float64Array) || !(packet.stops instanceof Uint32Array)) {
    throw new TypeError('Plate has invalid coordinate buffers');
  }
  const { coords, stops, paths } = packet;
  if (!paths.length || stops.length !== paths.length + 1 || stops[0] !== 0) {
    throw new Error('Plate directory does not match its paths');
  }
  if (coords.length !== stops.at(-1) * KNOT_SIZE) {
    throw new Error('Plate coordinate buffer is incomplete');
  }
  for (let index = 0; index < paths.length; index++) {
    if (stops[index + 1] < stops[index] + 2) {
      throw new Error('Every cut needs at least two knots');
    }
  }
}

export function clonePacket(packet) {
  // Independent copies of the dispatched coordinate buffers. The first dispatch
  // transfers its buffers to a station, so a supervised retry replays these
  // archived initial coordinates instead of re-reading the live drawing.
  return {
    layerId: packet.layerId,
    ink: packet.ink,
    paths: packet.paths.map(path => ({ ...path })),
    coords: packet.coords.slice(),
    stops: packet.stops.slice(),
  };
}

export function packetDigest(packet) {
  // Stable FNV-1a fingerprint of the exact coordinate bytes and path directory
  // that a station was given, used to prove a handoff replays the initial work.
  let hash = 0x811c9dc5;
  const feedBytes = bytes => {
    for (let i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  };
  feedBytes(new Uint8Array(packet.coords.buffer, packet.coords.byteOffset, packet.coords.byteLength));
  feedBytes(new Uint8Array(packet.stops.buffer, packet.stops.byteOffset, packet.stops.byteLength));
  const directory = packet.paths.map(path => path.id + ':' + path.closed + ':' + path.width).join('|');
  feedBytes(new TextEncoder().encode(directory));
  return 'fnv1a-' + hash.toString(16).padStart(8, '0');
}

export function inputTransfers(packet) {
  return [packet.coords.buffer, packet.stops.buffer];
}

export function outputTransfers(result) {
  return [result.samples.buffer, result.offsets.buffer];
}

export function sampleDirectory(packet, steps) {
  const offsets = new Uint32Array(packet.paths.length + 1);
  let total = 0;
  for (let index = 0; index < packet.paths.length; index++) {
    const knots = packet.stops[index + 1] - packet.stops[index];
    const segments = knots - (packet.paths[index].closed ? 0 : 1);
    total += segments * steps + 1;
    offsets[index + 1] = total;
  }
  return offsets;
}
