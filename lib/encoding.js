/**
 * Child-process text decoding for Windows.
 *
 * A redirected process on this platform emits one of three encodings:
 *   - UTF-16LE, only behind a BOM (PowerShell pipes, redirected files),
 *   - UTF-8, what PowerShell produces once OutputEncoding is pinned and what a
 *     `chcp 65001` cmd session produces,
 *   - the local OEM code page (936 / GBK here), which cmd uses by default.
 *
 * Guessing wrong turns CJK into "????" or "\uFFFD", so the decoder tests the
 * bytes instead of trusting a flag. UTF-16LE has no reliable signature without a
 * BOM for CJK text (every high byte is non-zero), so this module never guesses
 * UTF-16 — callers that want it must go through a BOM.
 */

/** True when the buffer carries a UTF-16LE byte order mark. */
function hasUtf16Bom(buffer) {
  return buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe;
}

/** Strict decode: null when the bytes are not valid UTF-8. */
function tryUtf8(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return null;
  }
}

/**
 * Decode one captured stream.
 * @param {Buffer} buffer Raw bytes.
 * @param {{ fallback?: string, utf16?: boolean }} [options]
 *   `fallback` is the OEM charset name. `utf16` forces UTF-16LE for callers that
 *   know the child was started with a wide-character switch (`cmd /u`), which
 *   emits UTF-16LE with no BOM at all.
 * @returns {string} Decoded text with any BOM removed.
 */
export function decodePipe(buffer, options = {}) {
  if (!buffer || buffer.length === 0) return "";
  if (options.utf16 === true) {
    return buffer.toString("utf16le").replace(/^\uFEFF/, "").replace(/\0+$/g, "");
  }
  const fallback = options.fallback ?? "gbk";
  if (hasUtf16Bom(buffer)) {
    return buffer.toString("utf16le").replace(/^\uFEFF/, "").replace(/\0+$/g, "");
  }
  const utf8 = tryUtf8(buffer);
  if (utf8 !== null) return utf8.replace(/^\uFEFF/, "");
  try {
    return new TextDecoder(fallback).decode(buffer);
  } catch {
    return buffer.toString("utf8").replace(/^\uFEFF/, "");
  }
}

/** Convenience wrapper for callers that hold a chunk list. */
export function decodeChunks(chunks, options) {
  return decodePipe(Buffer.concat(chunks), options);
}

/** Decode one line, deciding per line instead of per stream. */
function decodeLine(buffer, fallback) {
  if (buffer.length === 0) return "";
  const utf8 = tryUtf8(buffer);
  if (utf8 !== null) return utf8;
  try {
    return new TextDecoder(fallback).decode(buffer);
  } catch {
    return buffer.toString("utf8");
  }
}

/**
 * [line-decoder-v1] A long-lived console can switch code pages mid-session:
 * `chcp 65001` changes only what is written after it, so a single stream holds
 * OEM bytes (the startup banner) and UTF-8 bytes (everything the script prints).
 * Decoding the whole stream one way corrupts the other half, so each complete
 * line is decoded on its own, and an unterminated tail waits for more bytes so a
 * multi-byte character is never split.
 */
export function createLineDecoder(options = {}) {
  const fallback = options.fallback ?? "gbk";
  let pending = Buffer.alloc(0);
  return {
    /** Feed one chunk, get back the text of every complete line. */
    push(chunk) {
      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, Buffer.from(chunk)]);
      const lastBreak = pending.lastIndexOf(0x0a);
      if (lastBreak < 0) return "";
      const head = pending.subarray(0, lastBreak + 1);
      pending = pending.subarray(lastBreak + 1);
      return decodeLine(head, fallback);
    },
    /** Decode whatever is left, for a final read. */
    flush() {
      if (pending.length === 0) return "";
      const tail = decodeLine(pending, fallback);
      pending = Buffer.alloc(0);
      return tail;
    },
    /** True when a partial line is still buffered. */
    get hasPending() {
      return pending.length > 0;
    },
  };
}
