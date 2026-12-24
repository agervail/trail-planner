const FIT_EPOCH_MS = 631065600000;
const SEMICIRCLE_TO_DEG = 180 / 2147483648;
const BASE_TYPE_SIZES = [1, 1, 1, 2, 2, 4, 4, 1, 4, 8, 1, 2, 4, 1, 8, 8, 8];

function readValue(view, offset, baseType, littleEndian) {
  const size = BASE_TYPE_SIZES[baseType];
  if (size === undefined || offset + size > view.byteLength) return null;
  let invalid = true;
  for (let i = 0; i < size; i++) {
    if (view.getUint8(offset + i) !== 0xff) {
      invalid = false;
      break;
    }
  }
  if (invalid) return null;
  switch (baseType) {
    case 0:
    case 2:
    case 10:
    case 13:
      return view.getUint8(offset);
    case 1:
      return view.getInt8(offset);
    case 3:
      return view.getInt16(offset, littleEndian);
    case 4:
    case 11:
      return view.getUint16(offset, littleEndian);
    case 5:
      return view.getInt32(offset, littleEndian);
    case 6:
    case 12:
      return view.getUint32(offset, littleEndian);
    case 8:
      return view.getFloat32(offset, littleEndian);
    case 9:
      return view.getFloat64(offset, littleEndian);
    case 14:
      return Number(view.getBigInt64(offset, littleEndian));
    case 15:
    case 16:
      return Number(view.getBigUint64(offset, littleEndian));
    default:
      return null;
  }
}

export function parseFit(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 12) throw new Error('Fichier FIT trop court');
  const headerSize = view.getUint8(0);
  const dataSize = view.getUint32(4, true);
  const dataType = String.fromCharCode(
    view.getUint8(8),
    view.getUint8(9),
    view.getUint8(10),
    view.getUint8(11)
  );
  if (dataType !== '.FIT') throw new Error('Format FIT invalide');
  const end = Math.min(headerSize + dataSize, view.byteLength);
  let pos = headerSize;
  const definitions = new Map();
  const records = [];
  const sessions = [];
  let fileCreated = null;
  let lastTimestamp = 0;

  while (pos < end) {
    const header = view.getUint8(pos++);
    const compressed = (header & 0x80) !== 0;
    const isDefinition = !compressed && (header & 0x40) !== 0;
    const hasDevData = !compressed && (header & 0x20) !== 0;
    const localType = compressed ? (header >> 5) & 0x03 : header & 0x0f;

    if (isDefinition) {
      pos++;
      const littleEndian = view.getUint8(pos++) === 0;
      const globalMsgNum = view.getUint16(pos, littleEndian);
      pos += 2;
      const numFields = view.getUint8(pos++);
      const fields = [];
      for (let i = 0; i < numFields; i++) {
        fields.push({
          num: view.getUint8(pos),
          size: view.getUint8(pos + 1),
          type: view.getUint8(pos + 2) & 0x1f,
        });
        pos += 3;
      }
      const devFields = [];
      if (hasDevData) {
        const numDev = view.getUint8(pos++);
        for (let i = 0; i < numDev; i++) {
          devFields.push({ size: view.getUint8(pos + 1) });
          pos += 3;
        }
      }
      definitions.set(localType, { globalMsgNum, littleEndian, fields, devFields });
      continue;
    }

    const def = definitions.get(localType);
    if (!def) break;
    const values = {};
    for (const f of def.fields) {
      const v = readValue(view, pos, f.type, def.littleEndian);
      if (v !== null) values[f.num] = v;
      pos += f.size;
    }
    for (const f of def.devFields) pos += f.size;
    if (pos > end) break;

    if (compressed) {
      const offset = header & 0x1f;
      let ts = (lastTimestamp & ~0x1f) + offset;
      if (ts <= lastTimestamp) ts += 0x20;
      lastTimestamp = ts;
      if (values[253] === undefined) values[253] = ts;
    } else if (values[253] !== undefined) {
      lastTimestamp = values[253];
    }

    if (def.globalMsgNum === 20) records.push(values);
    else if (def.globalMsgNum === 18) sessions.push(values);
    else if (def.globalMsgNum === 0 && values[4] !== undefined) {
      fileCreated = FIT_EPOCH_MS + values[4] * 1000;
    }
  }

  const points = [];
  for (const r of records) {
    if (r[0] === undefined || r[1] === undefined) continue;
    points.push({
      lat: r[0] * SEMICIRCLE_TO_DEG,
      lon: r[1] * SEMICIRCLE_TO_DEG,
      ele: r[73] !== undefined ? r[73] / 5 - 500 : r[2] !== undefined ? r[2] / 5 - 500 : null,
      time: r[253] !== undefined ? FIT_EPOCH_MS + r[253] * 1000 : null,
      hr: r[3] !== undefined ? r[3] : null,
      distance: r[5] !== undefined ? r[5] / 100 : null,
    });
  }

  const session = {
    timer: 0,
    elapsed: 0,
    distance: 0,
    ascent: 0,
    descent: 0,
    avgHr: null,
    maxHr: null,
    sport: null,
    startTime: null,
  };
  let hrSum = 0;
  let hrWeight = 0;
  for (const s of sessions) {
    if (s[8] !== undefined) session.timer += s[8] / 1000;
    if (s[7] !== undefined) session.elapsed += s[7] / 1000;
    if (s[9] !== undefined) session.distance += s[9] / 100;
    if (s[22] !== undefined) session.ascent += s[22];
    if (s[23] !== undefined) session.descent += s[23];
    if (s[16] !== undefined && s[8] !== undefined) {
      hrSum += s[16] * (s[8] / 1000);
      hrWeight += s[8] / 1000;
    }
    if (s[17] !== undefined) session.maxHr = Math.max(session.maxHr ?? 0, s[17]);
    if (s[5] !== undefined && session.sport === null) session.sport = s[5];
    if (s[2] !== undefined && session.startTime === null) {
      session.startTime = FIT_EPOCH_MS + s[2] * 1000;
    }
  }
  if (hrWeight > 0) session.avgHr = hrSum / hrWeight;

  return { points, session, created: fileCreated };
}
