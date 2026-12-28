// Reading an answer somebody else sends (a registry, a download server, an app): Harbor stops at a size instead of
// checking it once everything is in memory. The time limit belongs to the request (its signal), which covers the body too.
/** The whole answer, or null when it is larger than `max` bytes (the rest is not read and the connection is dropped). */
export async function readWithin(body: AsyncIterable<Uint8Array> | null | undefined, max: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > max) return null; // leaving the loop cancels the stream
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
