/** Keeps the start and end of long output, which is where errors show. */
export function summarizeOutput(output: Buffer, headBytes: number, tailBytes: number): { text: string; truncated: boolean } {
  if (output.length <= headBytes + tailBytes) return { text: output.toString("utf8"), truncated: false };
  let headEnd = headBytes;
  let tailStart = output.length - tailBytes;
  // Move off the middle of a multi-byte character.
  while (headEnd > 0 && isContinuation(output[headEnd])) headEnd--;
  while (tailStart < output.length && isContinuation(output[tailStart])) tailStart++;
  const head = output.toString("utf8", 0, headEnd);
  const tail = output.toString("utf8", tailStart);
  return { text: `${head}\n...[truncated ${tailStart - headEnd} bytes]...\n${tail}`, truncated: true };
}

function isContinuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}
