const decoder = new TextDecoder();

/**
 * Base64 of UTF-8 text, decoded; null when it is not base64. The result is never longer than
 * the input, so the shell's cap on the decompressed body bounds it too.
 */
export function decodeBase64Utf8(encoded: string): string | null {
  try {
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}
