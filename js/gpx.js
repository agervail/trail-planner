function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function attr(attrs, name) {
  const m =
    attrs.match(new RegExp(name + '\\s*=\\s*"([^"]*)"')) ||
    attrs.match(new RegExp(name + "\\s*=\\s*'([^']*)'"));
  return m ? m[1] : null;
}

function tag(inner, name) {
  const m = inner.match(
    new RegExp('<(?:[\\w.-]+:)?' + name + '\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?' + name + '>')
  );
  return m ? m[1].trim() : null;
}

function num(raw) {
  if (raw === null) return null;
  const v = parseFloat(raw);
  return isFinite(v) ? v : null;
}

export function parseGpx(text) {
  const points = [];
  const re = /<(?:[\w.-]+:)?(trkpt|rtept)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?\1\s*>)/g;
  let m;
  while ((m = re.exec(text))) {
    const lat = num(attr(m[2], 'lat'));
    const lon = num(attr(m[2], 'lon'));
    if (lat === null || lon === null) continue;
    const inner = m[3] || '';
    const timeRaw = tag(inner, 'time');
    const hrRaw = tag(inner, 'hr');
    points.push({
      lat,
      lon,
      ele: num(tag(inner, 'ele')),
      time: timeRaw ? Date.parse(timeRaw) : null,
      hr: hrRaw !== null && isFinite(parseInt(hrRaw, 10)) ? parseInt(hrRaw, 10) : null,
      distance: num(tag(inner, 'distance')),
    });
  }
  const nameRaw = text.match(/<(?:[\w.-]+:)?name\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?name>/);
  const typeRaw = text.match(/<(?:[\w.-]+:)?type\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?type>/);
  return {
    name: nameRaw ? decodeXml(nameRaw[1].trim()) : null,
    type: typeRaw ? decodeXml(typeRaw[1].trim()) : null,
    points,
  };
}
