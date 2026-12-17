type AudioLengths = Record<string, number>;
export type VisitorAudioLengths = { VISITOR_AUDIO_LENGTHS?: AudioLengths } &
  Partial<Record<`VISITOR_AUDIO_LENGTHS_${number}`, AudioLengths>>;

const bindingName = (index: number) => index ? `VISITOR_AUDIO_LENGTHS_${index}` as const : 'VISITOR_AUDIO_LENGTHS' as const;
const maxBindingBytes = 5_000;

export function visitorAudioLengthBindings(lengths: AudioLengths) {
  const bindings: { name: ReturnType<typeof bindingName>; type: 'json'; json: AudioLengths }[] = [];
  const encoder = new TextEncoder();
  let chunk: AudioLengths = {};
  let bytes = 2;
  for (const [path, length] of Object.entries(lengths)) {
    const entryBytes = encoder.encode(`${JSON.stringify(path)}:${length}`).length;
    if (entryBytes + 2 > maxBindingBytes) throw new Error('Une taille audio dépasse la limite de configuration.');
    if (bytes + (bytes > 2 ? 1 : 0) + entryBytes > maxBindingBytes) {
      bindings.push({ name: bindingName(bindings.length), type: 'json', json: chunk });
      chunk = {};
      bytes = 2;
    }
    if (bytes > 2) bytes++;
    chunk[path] = length;
    bytes += entryBytes;
  }
  if (bytes > 2) bindings.push({ name: bindingName(bindings.length), type: 'json', json: chunk });
  return bindings;
}

export function visitorAudioLength(env: VisitorAudioLengths, path: string): number | undefined {
  for (let index = 0; ; index++) {
    const chunk = env[bindingName(index)];
    if (!chunk || Object.hasOwn(chunk, path)) return chunk?.[path];
  }
}
