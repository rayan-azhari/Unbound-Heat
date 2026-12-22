/**
 * 24-Hour Schedule Timeline Geometry (prepends midnight wrap-around block).
 */

export function parseMin(hhmm) {
  const [h, m] = String(hhmm || "00:00").split(":").map(Number);
  return Math.max(0, Math.min(1440, (h || 0) * 60 + (m || 0)));
}

export function tempColor(c) {
  const v = Number(c);
  if (v >= 21) return "linear-gradient(135deg, #c2410c, #9a3412)";
  if (v >= 19) return "linear-gradient(135deg, #b45309, #92400e)";
  if (v >= 17) return "linear-gradient(135deg, #1d4ed8, #1e40af)";
  return "linear-gradient(135deg, #1e3a5f, #172554)";
}

export function buildTimelineSegments(rawBlocks = []) {
  const blocks = [...(Array.isArray(rawBlocks) ? rawBlocks : [])]
    .filter((b) => b && typeof b.start === "string" && Number.isFinite(Number(b.targetC)))
    .map((b) => ({ ...b, targetC: Number(b.targetC), mins: parseMin(b.start) }))
    .sort((a, b) => a.mins - b.mins);

  if (blocks.length === 0) return [];

  const segments = [];
  // Prepend midnight wrap segment (00:00 -> firstBlock.mins) carrying previous night's final block
  if (blocks[0].mins > 0) {
    const wrapBlock = blocks[blocks.length - 1];
    segments.push({
      startMin: 0,
      endMin: blocks[0].mins,
      widthPct: (blocks[0].mins / 1440) * 100,
      targetC: wrapBlock.targetC,
      label: `${wrapBlock.label || "Night"} (cont.)`,
      wrapped: true,
    });
  }

  for (let i = 0; i < blocks.length; i++) {
    const startMin = blocks[i].mins;
    const endMin = i + 1 < blocks.length ? blocks[i + 1].mins : 1440;
    const dur = Math.max(0, endMin - startMin);
    if (dur <= 0) continue;
    segments.push({
      startMin,
      endMin,
      widthPct: (dur / 1440) * 100,
      targetC: blocks[i].targetC,
      label: blocks[i].label || "",
      wrapped: false,
    });
  }

  return segments;
}
