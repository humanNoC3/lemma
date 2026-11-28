// Map checkboxes in the preview back to "- [ ]" markers in the source so they can be ticked.
// Line-based scan that skips fenced code. If the count disagrees with what was rendered,
// the caller must not toggle (safe fallback: never edit the wrong line).

const TASK_RE = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\](?=[ \t]|$)/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Offsets of the character inside each "[ ]" / "[x]" in source order. */
export function findTaskMarkers(src: string): number[] {
  const out: number[] = [];
  let fence: string | null = null;
  let offset = 0;
  for (const line of src.split('\n')) {
    const f = FENCE_RE.exec(line.replace(/^(?:[ \t]*>)*/, ''));
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null;
    } else if (f) {
      fence = f[1]!;
    } else {
      const m = TASK_RE.exec(line);
      if (m) out.push(offset + m[1]!.length + 1);
    }
    offset += line.length + 1;
  }
  return out;
}

/** Returns the new source, or null when the source and preview do not line up. */
export function toggleTask(src: string, index: number, renderedCount: number): string | null {
  const markers = findTaskMarkers(src);
  if (markers.length !== renderedCount || index < 0 || index >= markers.length) return null;
  const at = markers[index]!;
  const next = src[at] === ' ' ? 'x' : ' ';
  return src.slice(0, at) + next + src.slice(at + 1);
}
