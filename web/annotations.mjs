export const MAX_ANNOTATIONS = 6;
export const MAX_ANNOTATION_NOTE = 160;

// Shared by the browser and receipt store. Boxes are in the full, oriented
// image, never the zoomed viewport. Reject bad data rather than clipping it.
export function cloneAnnotations(value) {
  if (!Array.isArray(value) || value.length > MAX_ANNOTATIONS) {
    throw new Error(`每张图最多圈选 ${MAX_ANNOTATIONS} 处。`);
  }
  return Array.from(value, mark => {
    if (!mark || typeof mark !== 'object' || Array.isArray(mark) ||
        !Object.hasOwn(mark, 'box') || !Object.hasOwn(mark, 'note') || Object.keys(mark).length !== 2) {
      throw new Error('圈选格式不正确。');
    }
    const { box, note } = mark;
    if (typeof note !== 'string' || note.length > MAX_ANNOTATION_NOTE) {
      throw new Error(`每处圈选备注最多 ${MAX_ANNOTATION_NOTE} 个字符。`);
    }
    if (!Array.isArray(box) || box.length !== 4 ||
        !Array.from(box).every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
        box[0] >= box[2] || box[1] >= box[3]) {
      throw new Error('圈选范围无效。');
    }
    // JSON serializes -0 as 0; keep exact retries stable after a disk round trip.
    return { box: box.map(n => n === 0 ? 0 : n), note };
  });
}
