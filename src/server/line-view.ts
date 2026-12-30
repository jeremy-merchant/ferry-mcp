/** Shows a long text in pieces that fit a tool answer, and where the next piece starts. */
const DIFF_VIEW_MAX_BYTES = 50 * 1024;
const DIFF_VIEW_MAX_LINES = 2_000;

function utf8ByteSlice(text: string, requestedStartByte: number, maxBytes: number) {
  const buffer = Buffer.from(text, "utf8");
  let startByte = Math.max(0, Math.min(Math.floor(requestedStartByte), buffer.length));
  while (startByte < buffer.length && (buffer[startByte]! & 0xc0) === 0x80) startByte += 1;
  let endByte = Math.min(buffer.length, startByte + Math.max(0, maxBytes));
  while (endByte > startByte && endByte < buffer.length && (buffer[endByte]! & 0xc0) === 0x80) endByte -= 1;
  return {
    text: buffer.subarray(startByte, endByte).toString("utf8"),
    startByte,
    endByte,
    totalBytes: buffer.length,
    truncated: endByte < buffer.length,
  };
}

export function boundedLineView(
  text: string,
  offset = 0,
  byteOffset = 0,
  maxBytes = DIFF_VIEW_MAX_BYTES,
  maxLines = DIFF_VIEW_MAX_LINES,
) {
  const lines = text.split(/\r?\n/u);
  const totalLines = lines.length;
  const startIndex = Math.max(0, Math.min(Math.floor(offset), totalLines));
  const requestedStartByteOffset = Math.max(0, Math.floor(byteOffset));
  let endIndex = startIndex;
  let content = "";
  let returnedBytes = 0;
  let firstLineExceedsLimit = false;
  let normalizedStartByteOffset = requestedStartByteOffset;
  let partialLineNextByteOffset: number | null = null;
  while (endIndex < totalLines && endIndex - startIndex < maxLines) {
    const separator = endIndex === startIndex ? "" : "\n";
    const line = lines[endIndex] ?? "";
    const currentByteOffset = endIndex === startIndex ? requestedStartByteOffset : 0;
    const remaining = utf8ByteSlice(line, currentByteOffset, Number.MAX_SAFE_INTEGER);
    if (endIndex === startIndex) normalizedStartByteOffset = remaining.startByte;
    const pieceBytes = Buffer.byteLength(separator, "utf8") + Buffer.byteLength(remaining.text, "utf8");
    if (returnedBytes + pieceBytes > maxBytes) {
      if (endIndex === startIndex && returnedBytes === 0) {
        const budget = Math.max(0, maxBytes - Buffer.byteLength(separator, "utf8"));
        const segment = utf8ByteSlice(line, currentByteOffset, budget);
        normalizedStartByteOffset = segment.startByte;
        content = `${separator}${segment.text}`;
        returnedBytes = Buffer.byteLength(content, "utf8");
        firstLineExceedsLimit = true;
        if (segment.truncated) partialLineNextByteOffset = segment.endByte;
        else endIndex += 1;
      }
      break;
    }
    content += `${separator}${remaining.text}`;
    returnedBytes += pieceBytes;
    endIndex += 1;
  }
  const truncated = partialLineNextByteOffset !== null || endIndex < totalLines;
  const nextOffset = partialLineNextByteOffset !== null
    ? startIndex
    : truncated ? endIndex : null;
  const nextByteOffset = partialLineNextByteOffset !== null
    ? partialLineNextByteOffset
    : truncated ? 0 : null;
  return {
    content,
    totalBytes: Buffer.byteLength(text, "utf8"),
    returnedBytes,
    totalLines,
    startLine: startIndex < totalLines ? startIndex + 1 : totalLines,
    endLine: partialLineNextByteOffset !== null
      ? startIndex + 1
      : endIndex > startIndex ? endIndex : startIndex,
    startByteOffset: normalizedStartByteOffset,
    truncated,
    nextOffset,
    nextByteOffset,
    firstLineExceedsLimit,
    maxBytes,
    maxLines,
  };
}
