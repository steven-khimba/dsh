const MAX_SSE_FRAME_CHARS = 4 * 1024 * 1024;

/** Split decoded SSE text on blank lines, even when CRLF crosses chunks. */
export function modelSseFrames() {
  let buffer = '';
  let offset = 0;
  let lastLineEnd = -1;
  const newline = /[\r\n]/gu;

  return (text: string, emit: (frame: string, separator: string) => void, final = false): boolean => {
    buffer += text;
    let frameStart = 0;
    let match: RegExpExecArray | null;
    newline.lastIndex = offset;
    while ((match = newline.exec(buffer)) !== null) {
      const start = match.index;
      if (start !== offset) lastLineEnd = -1;
      offset = start;
      if (match[0] === '\r' && start + 1 === buffer.length && !final) break;
      offset += match[0] === '\r' && buffer[start + 1] === '\n' ? 2 : 1;
      newline.lastIndex = offset;
      if (lastLineEnd === -1) {
        lastLineEnd = start;
        continue;
      }
      if (lastLineEnd - frameStart > MAX_SSE_FRAME_CHARS) return false;
      emit(buffer.slice(frameStart, lastLineEnd), buffer.slice(lastLineEnd, offset));
      frameStart = offset;
      lastLineEnd = -1;
    }

    if (frameStart) {
      buffer = buffer.slice(frameStart);
      offset -= frameStart;
      if (lastLineEnd !== -1) lastLineEnd -= frameStart;
    }
    if (final) {
      if (buffer.length > MAX_SSE_FRAME_CHARS) return false;
      if (buffer) emit(buffer, '');
      return true;
    }
    // A trailing line ending and a possible split CRLF are part of the
    // separator if the next chunk completes a blank line.
    const pendingEnd = buffer.length <= offset + 1 && (buffer.length === offset || buffer[offset] === '\r');
    const frameLength = pendingEnd ? (lastLineEnd === -1 ? offset : lastLineEnd) : buffer.length;
    if (!pendingEnd) {
      offset = buffer.length;
      lastLineEnd = -1;
    }
    return frameLength <= MAX_SSE_FRAME_CHARS;
  };
}
