class ByteWriter {
  constructor() {
    this.bytes = [];
  }
  u8(v) {
    this.bytes.push(v & 0xff);
  }
  u16(v) {
    this.bytes.push(v & 0xff, (v >> 8) & 0xff);
  }
  u32(v) {
    this.bytes.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
  }
  i32(v) {
    this.u32(v >>> 0);
  }
  raw(arr) {
    this.bytes.push(...arr);
  }
  toBuffer() {
    return new Uint8Array(this.bytes).buffer;
  }
}

function definition(w, local, globalNum, fields) {
  w.u8(0x40 | local);
  w.u8(0);
  w.u8(0);
  w.u16(globalNum);
  w.u8(fields.length);
  for (const f of fields) {
    w.u8(f.num);
    w.u8(f.size);
    w.u8(f.type);
  }
}

export function degToSemicircles(deg) {
  return Math.round((deg * 2147483648) / 180);
}

export function eleToRaw(ele) {
  return Math.round((ele + 500) * 5);
}

export function buildFit({ records, session }) {
  const w = new ByteWriter();
  w.raw([12, 0x10, 0x80, 0x52, 0, 0, 0, 0]);
  w.raw([0x2e, 0x46, 0x49, 0x54]);
  const dataStart = w.bytes.length;

  definition(w, 0, 20, [
    { num: 253, size: 4, type: 6 },
    { num: 0, size: 4, type: 5 },
    { num: 1, size: 4, type: 5 },
    { num: 73, size: 4, type: 6 },
    { num: 3, size: 1, type: 2 },
    { num: 5, size: 4, type: 6 },
  ]);
  for (const r of records) {
    w.u8(0);
    w.u32(r.timestamp);
    w.i32(degToSemicircles(r.lat));
    w.i32(degToSemicircles(r.lon));
    w.u32(eleToRaw(r.ele));
    w.u8(r.hr);
    w.u32(Math.round(r.distance * 100));
  }

  definition(w, 1, 18, [
    { num: 253, size: 4, type: 6 },
    { num: 2, size: 4, type: 6 },
    { num: 7, size: 4, type: 6 },
    { num: 8, size: 4, type: 6 },
    { num: 9, size: 4, type: 6 },
    { num: 16, size: 1, type: 2 },
    { num: 17, size: 1, type: 2 },
    { num: 22, size: 2, type: 4 },
    { num: 5, size: 1, type: 0 },
  ]);
  w.u8(1);
  w.u32(session.timestamp);
  w.u32(session.startTime);
  w.u32(Math.round(session.elapsed * 1000));
  w.u32(Math.round(session.timer * 1000));
  w.u32(Math.round(session.distance * 100));
  w.u8(session.avgHr);
  w.u8(session.maxHr);
  w.u16(session.ascent);
  w.u8(session.sport);

  const dataSize = w.bytes.length - dataStart;
  w.bytes[4] = dataSize & 0xff;
  w.bytes[5] = (dataSize >> 8) & 0xff;
  w.bytes[6] = (dataSize >> 16) & 0xff;
  w.bytes[7] = (dataSize >>> 24) & 0xff;
  return w.toBuffer();
}
