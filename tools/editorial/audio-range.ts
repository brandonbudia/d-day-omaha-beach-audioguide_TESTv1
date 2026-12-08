export function audioRange(header: string | null | undefined, fileSize: number) {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i);
  if (!match) return undefined;
  const [, first, last] = match;
  if (!first && !last) return undefined;
  const size = BigInt(fileSize);
  const bound = size - 1n;
  const suffix = first ? 0n : BigInt(last);
  const start = first ? BigInt(first) : suffix >= size ? 0n : size - suffix;
  const requestedEnd = first && last ? BigInt(last) : bound;
  const end = requestedEnd > bound ? bound : requestedEnd;
  if (start > end) return null;
  return { start: Number(start), end: Number(end) };
}
