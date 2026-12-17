const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** A 16 character base62 id: short for agents to read and copy, random enough never to collide across machines. */
export function newId(length = 16): string {
  let id = "";
  while (id.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      // Masking to 6 bits and skipping 62 and 63 keeps every character equally likely.
      const value = byte & 63;
      if (value < 62 && id.length < length) id += ALPHABET[value];
    }
  }
  return id;
}
