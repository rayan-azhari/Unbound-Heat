/**
 * Unbound Heat v3.1.0: Pure backup export & restore framing helpers (zero external dependencies).
 * Handles UHBK v1/v2/v3 streaming binary encrypted archives, gzipped NDJSON, plain NDJSON (`type: "meta"`),
 * and legacy JSON encrypted/redacted backups.
 */

export function buildBackupExportRequest({ encrypted = false, passphrase = "" } = {}) {
  if (encrypted) {
    return {
      url: "/api/backup",
      fallbackFilename: "unbound-heat-backup-encrypted.uhbak",
      options: {
        method: "POST",
        body: { format: "ndjson", includeSecrets: true, passphrase: String(passphrase || "") },
      },
    };
  }
  return {
    url: "/api/backup?format=ndjson",
    fallbackFilename: "unbound-heat-backup.ndjson.gz",
    options: { method: "GET" },
  };
}

/**
 * Inspect uploaded backup file bytes and classify transport contentType + passphrase requirement.
 * Throws descriptive errors for corrupt/invalid JSON before transmitting to the server.
 */
export function classifyBackupUpload(rawBytes) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || 0);
  if (bytes.length === 0) {
    throw new Error("Selected backup file is empty");
  }

  // 1. Streaming AES-256-GCM binary framing: "UHBK" + version byte (1, 2, or 3)
  const magicAscii = bytes.length >= 4
    ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    : "";
  const isBinaryEncrypted =
    bytes.length >= 5 &&
    magicAscii === "UHBK" &&
    (bytes[4] === 1 || bytes[4] === 2 || bytes[4] === 3 || bytes[4] === 0x31);

  if (isBinaryEncrypted) {
    return {
      kind: "uhbk_binary",
      contentType: "application/octet-stream",
      needsPassphrase: true,
      body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }

  // 2. Gzip-compressed NDJSON or JSON
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGzip) {
    return {
      kind: "gzip",
      contentType: "application/gzip",
      needsPassphrase: false,
      body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }

  // 3. Plaintext UTF-8 NDJSON or JSON
  const text = new TextDecoder().decode(bytes);
  const trimmed = text.trim();
  const isNdjson =
    trimmed.startsWith('{"type":"meta","format":"unbound-heat-backup-ndjson"') ||
    trimmed.startsWith('{"type":"header"');
  if (isNdjson) {
    return {
      kind: "ndjson",
      contentType: "application/x-ndjson",
      needsPassphrase: false,
      body: text,
    };
  }

  const parsed = JSON.parse(trimmed);
  const needsPassphrase = parsed?.format === "unbound-heat-encrypted-backup";
  return {
    kind: needsPassphrase ? "json_encrypted" : "json",
    contentType: "application/json",
    needsPassphrase,
    body: text,
  };
}
