// Shortens a label to what fits in a chart tile of the given width, at roughly charWidth pixels a character.
export function fitText(value: string, width: number, charWidth = 6.1) {
  const max = Math.max(3, Math.floor((width - 14) / charWidth));
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
