'use strict';
/**
 * Minimal, zero-dependency OSC 1.0/1.1 message encoder and decoder.
 *
 * Reference: OSC 1.0 (CNMAT) + OSC 1.1 additions (T / F / N / I tags).
 * Note: T and F tags carry NO payload bytes in OSC 1.1.
 */

/** Bytes needed to pad `n` up to the next multiple of 4. */
function padTo4(n) {
  return (4 - (n % 4)) % 4;
}

/** OSC-string: UTF-8 bytes, NUL terminated, padded to 4-byte boundary. */
function str(value) {
  const body = Buffer.from(String(value), 'utf8');
  // At least one NUL byte, then pad to multiple of 4.
  const nulAndPad = 1 + padTo4(body.length + 1);
  return Buffer.concat([body, Buffer.alloc(nulAndPad)]);
}

function int32(v) {
  const b = Buffer.alloc(4);
  b.writeInt32BE(v | 0);
  return b;
}

function float32(v) {
  const b = Buffer.alloc(4);
  b.writeFloatBE(Number(v));
  return b;
}

function double64(v) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(Number(v));
  return b;
}

/** OSC-blob: int32 length, raw bytes, padded to 4-byte boundary. */
function blob(input) {
  const body = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const head = Buffer.alloc(4);
  head.writeInt32BE(body.length);
  return Buffer.concat([head, body, Buffer.alloc(padTo4(body.length))]);
}

/**
 * Build an OSC message from an explicit address and typed value descriptors.
 * Booleans are automatically encoded as OSC 1.1 'T' or 'F' tags with zero payload.
 *
 * Supported item forms:
 *   - string  -> 's'
 *   - boolean -> 'T' / 'F'
 *   - { type: 'i'|'f'|'d'|'s'|'b'|'bool', value }
 *
 * @param {string} address
 * @param {Array<string|boolean|{type: string, value: any}>} values
 * @returns {Buffer}
 */
function buildMessage(address, values = []) {
  let tags = '';
  const payloadArgs = [];

  for (const item of values) {
    if (typeof item === 'boolean') {
      tags += item ? 'T' : 'F';
    } else if (typeof item === 'string') {
      tags += 's';
      payloadArgs.push(item);
    } else if (item && typeof item === 'object' && typeof item.type === 'string') {
      if (item.type === 'bool') {
        tags += item.value ? 'T' : 'F';
      } else {
        tags += item.type;
        if (item.type !== 'T' && item.type !== 'F' && item.type !== 'N' && item.type !== 'I') {
          payloadArgs.push(item.value);
        }
      }
    } else {
      throw new Error('Unsupported OSC argument descriptor: ' + typeof item);
    }
  }

  return build(address, tags, payloadArgs);
}

/**
 * Build an OSC message packet with explicit type tags.
 *
 * @param {string} address  OSC address, e.g. "/chatbox/input"
 * @param {string} typeTags Type tag string WITHOUT the leading comma, e.g. "sTF"
 * @param {any[]}  args     Values for payload-carrying tags (s/i/f/d/b) in order
 * @returns {Buffer}
 */
function build(address, typeTags, args = []) {
  if (typeof address !== 'string' || !address.startsWith('/')) {
    throw new Error('OSC address must start with "/": ' + address);
  }
  const tags = String(typeTags || '');
  const parts = [str(address), str(',' + tags)];
  let ai = 0;

  for (const t of tags) {
    switch (t) {
      case 'i':
        parts.push(int32(args[ai++]));
        break;
      case 'f':
        parts.push(float32(args[ai++]));
        break;
      case 's':
        parts.push(str(args[ai++]));
        break;
      case 'b':
        parts.push(blob(args[ai++]));
        break;
      case 'd':
        parts.push(double64(args[ai++]));
        break;
      case 'T':
      case 'F':
      case 'N':
      case 'I':
        // OSC 1.1: no payload bytes
        break;
      default:
        throw new Error('Unsupported OSC type tag: "' + t + '"');
    }
  }
  return Buffer.concat(parts);
}

/**
 * Decode an OSC message packet (primarily for verification & unit tests).
 *
 * @param {Buffer} buf
 * @returns {{ address: string, typeTags: string, args: any[] }}
 */
function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) {
    throw new Error('Invalid OSC buffer');
  }
  let offset = 0;

  function readStr() {
    const nul = buf.indexOf(0, offset);
    if (nul === -1) throw new Error('Unterminated OSC string at offset ' + offset);
    const val = buf.toString('utf8', offset, nul);
    offset = nul + 1 + padTo4(nul - offset + 1);
    return val;
  }

  const address = readStr();
  const tagRaw = readStr();
  if (!tagRaw.startsWith(',')) throw new Error('Invalid OSC type tag string: ' + tagRaw);
  const typeTags = tagRaw.slice(1);
  const args = [];

  for (const t of typeTags) {
    switch (t) {
      case 's':
        args.push(readStr());
        break;
      case 'i':
        args.push(buf.readInt32BE(offset));
        offset += 4;
        break;
      case 'f':
        args.push(buf.readFloatBE(offset));
        offset += 4;
        break;
      case 'd':
        args.push(buf.readDoubleBE(offset));
        offset += 8;
        break;
      case 'b': {
        const len = buf.readInt32BE(offset);
        offset += 4;
        args.push(Buffer.from(buf.subarray(offset, offset + len)));
        offset += len + padTo4(len);
        break;
      }
      case 'T':
        args.push(true);
        break;
      case 'F':
        args.push(false);
        break;
      case 'N':
        args.push(null);
        break;
      case 'I':
        args.push(Infinity);
        break;
      default:
        throw new Error('Unsupported OSC type tag in packet: "' + t + '"');
    }
  }

  return { address, typeTags, args };
}

module.exports = { build, buildMessage, parse, str, int32, float32, double64, blob, padTo4 };
