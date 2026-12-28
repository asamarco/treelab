const UTF8_BOM = [0xef, 0xbb, 0xbf];

export function decodeAttachmentText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const hasBom = UTF8_BOM.every((byte, index) => bytes[index] === byte);
  const body = hasBom ? bytes.subarray(UTF8_BOM.length) : bytes;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return new TextDecoder("windows-1252").decode(body);
  }
}
