import * as DateTime from "effect/DateTime";

// Both ends remember the same recent strings, layouts and records, so a message carries references
// and changed fields. That memory follows from the messages so far: encode one only when nothing
// can hold it back or reorder it any more, and mirror every encoder change in the decoder.

export const COMPACT_WIRE_QUERY_PARAM = "compactWire";
/** Change it with the format: a peer that does not know the value answers in JSON. */
export const COMPACT_WIRE_VERSION = "1";

type JsonObject = Record<string, unknown>;

const MAX_STRINGS = 4_096;
const MAX_LAYOUTS = 1_024;
const MAX_RECORDS = 1_024;
const MAX_REMEMBERED_STRING = 600;
/** A shared prefix and suffix shorter than this costs more to describe than to repeat. */
const MIN_SHARED_CHARS = 12;

const NULL = 0;
const TRUE = 1;
const FALSE = 2;
const SAME = 3;
const INTEGER = 4;
const NEGATIVE_INTEGER = 5;
const FLOAT = 6;
const NUMBER_ABOVE = 7;
const NUMBER_BELOW = 8;
const TEXT = 9;
const ESCAPED_TEXT = 10;
const KNOWN_TEXT = 11;
const EDITED_TEXT = 12;
const JOINED_TEXT = 13;
const UUID = 14;
const TIME_LATER = 15;
const TIME_EARLIER = 16;
const ARRAY = 17;
const NEW_OBJECT = 18;
const CHANGED_RECORD = 19;
const CHANGED_OBJECT = 20;
const LIKE_LAST_OBJECT = 21;
const SMALL_INTEGER = 32;
const SMALL_INTEGERS = 96;
const KNOWN_TEXT_SHORT = 128;
const SHORT_REFERENCES = 128;

const LAYOUT_OF_BASE = 0;
const LAYOUT_INLINE = 1;
const LAYOUT_KNOWN = 2;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Ids embed other ids, escaped once more at each level.
const ID_SEPARATOR = /(:|%(?:25)*3A)/;

/** Numeric ids are counters, such as RPC requests; remembering them would push out real records. */
const isCounter = (text: string) => /^\d+$/.test(text);

const isoTime = (epochMs: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMs));

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const layoutKeys = (keys: ReadonlyArray<string>) => JSON.stringify(keys);

class Memory {
  readonly #strings: Array<string> = [];
  readonly #stringSlots = new Map<string, number>();
  #nextString = 0;
  readonly #layouts: Array<ReadonlyArray<string>> = [];
  readonly #layoutSlots = new Map<string, number>();
  readonly #records = new Map<string, JsonObject>();
  readonly #lastOfLayout = new Map<string, JsonObject>();
  time = 0;

  slotOf(text: string) {
    return this.#stringSlots.get(text);
  }
  stringAt(slot: number): string {
    const text = this.#strings[slot];
    if (text === undefined) throw new Error("Compact message refers to unknown text");
    return text;
  }
  rememberString(text: string) {
    if (text.length < 3 || text.length > MAX_REMEMBERED_STRING || isCounter(text)) return;
    if (this.#stringSlots.has(text)) return;
    const slot = this.#nextString;
    this.#nextString = (slot + 1) % MAX_STRINGS;
    const evicted = this.#strings[slot];
    if (evicted !== undefined) this.#stringSlots.delete(evicted);
    this.#strings[slot] = text;
    this.#stringSlots.set(text, slot);
  }

  layoutSlot(key: string) {
    return this.#layoutSlots.get(key);
  }
  layoutAt(slot: number): ReadonlyArray<string> {
    const keys = this.#layouts[slot];
    if (keys === undefined) throw new Error("Compact message refers to an unknown layout");
    return keys;
  }
  /** Objects keyed by data, not by field names, would otherwise fill this for good. */
  rememberLayout(keys: ReadonlyArray<string>, key: string) {
    if (this.#layouts.length >= MAX_LAYOUTS || this.#layoutSlots.has(key)) return;
    this.#layoutSlots.set(key, this.#layouts.length);
    this.#layouts.push(keys);
  }

  record(id: string) {
    return this.#records.get(id);
  }
  lastOfLayout(key: string) {
    return this.#lastOfLayout.get(key);
  }
  rememberObject(value: JsonObject, key: string) {
    if (this.#layoutSlots.has(key)) this.#lastOfLayout.set(key, value);
    const { id } = value;
    if (typeof id !== "string" || isCounter(id)) return;
    this.#records.delete(id);
    this.#records.set(id, value);
    if (this.#records.size > MAX_RECORDS) {
      this.#records.delete(this.#records.keys().next().value!);
    }
  }
}

function isSame(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => isSame(value, right[index]))
    );
  }
  if (!isObject(left) || !isObject(right)) return false;
  const keys = Object.keys(left);
  const rightKeys = Object.keys(right);
  // The order counts: the decoder keeps the old object, and JSON would have kept the new order.
  return (
    keys.length === rightKeys.length &&
    keys.every((key, index) => key === rightKeys[index] && isSame(left[key], right[key]))
  );
}

// Without this check UTF-8 would silently replace a lone surrogate.
const hasLoneSurrogate = (text: string) => /\p{Surrogate}/u.test(text);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** One per connection. Takes what `JSON.parse` returns, which must not change afterwards. */
export function makeCompactEncoder(): (message: unknown) => Uint8Array {
  const memory = new Memory();
  let bytes = new Uint8Array(16 * 1024);
  let view = new DataView(bytes.buffer);
  let length = 0;

  const reserve = (extra: number) => {
    if (length + extra <= bytes.length) return;
    const grown = new Uint8Array(Math.max(bytes.length * 2, length + extra));
    grown.set(bytes);
    bytes = grown;
    view = new DataView(bytes.buffer);
  };
  const byte = (value: number) => {
    reserve(1);
    bytes[length++] = value;
  };
  const count = (value: number) => {
    reserve(8);
    let rest = value;
    while (rest >= 128) {
      bytes[length++] = (rest % 128) | 128;
      rest = Math.floor(rest / 128);
    }
    bytes[length++] = rest;
  };
  const utf8 = (text: string) => {
    const encoded = textEncoder.encode(text);
    count(encoded.length);
    reserve(encoded.length);
    bytes.set(encoded, length);
    length += encoded.length;
  };

  const writeEdit = (text: string, base: string): boolean => {
    const limit = Math.min(text.length, base.length);
    let start = 0;
    while (start < limit && text.charCodeAt(start) === base.charCodeAt(start)) start += 1;
    let end = 0;
    while (
      end < limit - start &&
      text.charCodeAt(text.length - 1 - end) === base.charCodeAt(base.length - 1 - end)
    ) {
      end += 1;
    }
    if (start + end < MIN_SHARED_CHARS) return false;
    const middle = text.slice(start, text.length - end);
    if (hasLoneSurrogate(middle)) return false;
    byte(EDITED_TEXT);
    count(start);
    count(end);
    utf8(middle);
    return true;
  };

  const writeText = (text: string, base: unknown): void => {
    const slot = memory.slotOf(text);
    if (slot !== undefined) {
      if (slot < SHORT_REFERENCES) return byte(KNOWN_TEXT_SHORT + slot);
      byte(KNOWN_TEXT);
      return count(slot - SHORT_REFERENCES);
    }
    if (text.length === 24 && text.endsWith("Z")) {
      const time = Date.parse(text);
      if (!Number.isNaN(time) && isoTime(time) === text) {
        byte(time < memory.time ? TIME_EARLIER : TIME_LATER);
        count(Math.abs(time - memory.time));
        memory.time = time;
        return;
      }
    }
    if (text.length === 36 && UUID_PATTERN.test(text)) {
      byte(UUID);
      reserve(16);
      const digits = text.replaceAll("-", "");
      for (let index = 0; index < 32; index += 2) {
        bytes[length++] = Number.parseInt(digits.slice(index, index + 2), 16);
      }
      return memory.rememberString(text);
    }
    if (typeof base === "string" && writeEdit(text, base)) return memory.rememberString(text);
    if (text.length > 20 && text.length <= MAX_REMEMBERED_STRING && !/\s/.test(text)) {
      const parts = text.split(ID_SEPARATOR);
      if (parts.length > 2) {
        byte(JOINED_TEXT);
        count(parts.length);
        for (const part of parts) writeText(part, undefined);
        return memory.rememberString(text);
      }
    }
    if (hasLoneSurrogate(text)) {
      byte(ESCAPED_TEXT);
      utf8(JSON.stringify(text));
    } else {
      byte(TEXT);
      utf8(text);
    }
    memory.rememberString(text);
  };

  const writeNumber = (value: number, base: unknown): void => {
    if (!Number.isSafeInteger(value)) {
      byte(FLOAT);
      reserve(8);
      view.setFloat64(length, value, true);
      length += 8;
      return;
    }
    if (value >= 0 && value < SMALL_INTEGERS) return byte(SMALL_INTEGER + value);
    if (typeof base === "number" && Number.isSafeInteger(value - base)) {
      byte(value < base ? NUMBER_BELOW : NUMBER_ABOVE);
      return count(Math.abs(value - base));
    }
    byte(value < 0 ? NEGATIVE_INTEGER : INTEGER);
    count(Math.abs(value));
  };

  const writeObject = (value: JsonObject, previous: unknown): void => {
    const keys = Object.keys(value);
    const key = layoutKeys(keys);
    const { id } = value;
    const record = typeof id === "string" ? memory.record(id) : undefined;
    const last = memory.lastOfLayout(key);
    // The object in the same place helps only when it is the same kind of object.
    const inPlace =
      record === undefined &&
      isObject(previous) &&
      (last === undefined || layoutKeys(Object.keys(previous)) === key)
        ? previous
        : undefined;
    const base = record ?? inPlace ?? last;
    if (record !== undefined) {
      byte(CHANGED_RECORD);
      writeText(id as string, undefined);
    } else if (inPlace !== undefined) {
      byte(CHANGED_OBJECT);
    } else {
      byte(last === undefined ? NEW_OBJECT : LIKE_LAST_OBJECT);
    }
    const slot = memory.layoutSlot(key);
    if (base !== undefined && base !== last && layoutKeys(Object.keys(base)) === key) {
      count(LAYOUT_OF_BASE);
    } else if (slot !== undefined) {
      count(LAYOUT_KNOWN + slot);
    } else {
      count(LAYOUT_INLINE);
      count(keys.length);
      for (const name of keys) writeText(name, undefined);
      memory.rememberLayout(keys, key);
    }
    const olds = keys.map((name) =>
      base !== undefined && Object.hasOwn(base, name) ? base[name] : undefined,
    );
    const changed = keys.map(
      (name, index) => olds[index] === undefined || !isSame(value[name], olds[index]),
    );
    if (base !== undefined) {
      for (let start = 0; start < keys.length; start += 8) {
        let mask = 0;
        for (let bit = 0; bit < 8 && start + bit < keys.length; bit += 1) {
          if (changed[start + bit]) mask |= 1 << bit;
        }
        byte(mask);
      }
    }
    for (let index = 0; index < keys.length; index += 1) {
      if (changed[index]) write(value[keys[index]!], olds[index]);
    }
    memory.rememberObject(value, key);
  };

  const write = (value: unknown, previous: unknown): void => {
    if (value === null) return byte(NULL);
    if (typeof value === "string") return writeText(value, previous);
    if (typeof value === "number") return writeNumber(value, previous);
    if (typeof value === "boolean") return byte(value ? TRUE : FALSE);
    if (!Array.isArray(value)) return writeObject(value as JsonObject, previous);
    byte(ARRAY);
    count(value.length);
    const olds = Array.isArray(previous) ? previous : [];
    for (let index = 0; index < value.length; index += 1) {
      const old = olds[index];
      if (old !== undefined && isSame(value[index], old)) byte(SAME);
      else write(value[index], old);
    }
  };

  return (message) => {
    length = 0;
    write(message, undefined);
    const body = bytes.slice(0, length);
    length = 0;
    count(body.length);
    const framed = new Uint8Array(length + body.length);
    framed.set(bytes.subarray(0, length));
    framed.set(body, length);
    return framed;
  };
}

/** One per connection. Takes the encoder's bytes cut anywhere and returns the messages they complete. */
export function makeCompactDecoder(): (chunk: Uint8Array) => Array<unknown> {
  const memory = new Memory();
  let pending: Uint8Array = new Uint8Array(0);
  let bytes = pending;
  let position = 0;

  const byte = (): number => {
    const value = bytes[position++];
    if (value === undefined) throw new Error("Compact message ends early");
    return value;
  };
  const count = (): number => {
    let value = 0;
    let scale = 1;
    let next: number;
    do {
      next = byte();
      value += (next & 127) * scale;
      scale *= 128;
    } while (next >= 128);
    return value;
  };
  const utf8 = (): string => {
    const size = count();
    const start = position;
    position += size;
    if (position > bytes.length) throw new Error("Compact message ends early");
    // Calling into the native decoder costs more than a short string does.
    if (size <= 32) {
      let text = "";
      for (let index = start; index < position; index += 1) {
        const code = bytes[index]!;
        if (code >= 128) return textDecoder.decode(bytes.subarray(start, position));
        text += String.fromCharCode(code);
      }
      return text;
    }
    return textDecoder.decode(bytes.subarray(start, position));
  };
  const remembered = (text: string) => {
    memory.rememberString(text);
    return text;
  };
  const time = (change: number) => {
    memory.time += change;
    return isoTime(memory.time);
  };

  const readText = (tag: number, base: unknown): string => {
    if (tag >= KNOWN_TEXT_SHORT) return memory.stringAt(tag - KNOWN_TEXT_SHORT);
    switch (tag) {
      case KNOWN_TEXT:
        return memory.stringAt(count() + SHORT_REFERENCES);
      case TIME_LATER:
        return time(count());
      case TIME_EARLIER:
        return time(-count());
      case UUID: {
        let digits = "";
        for (let index = 0; index < 16; index += 1) digits += byte().toString(16).padStart(2, "0");
        return remembered(
          `${digits.slice(0, 8)}-${digits.slice(8, 12)}-${digits.slice(12, 16)}-${digits.slice(16, 20)}-${digits.slice(20)}`,
        );
      }
      case EDITED_TEXT: {
        if (typeof base !== "string") throw new Error("Compact message edits missing text");
        const start = count();
        const end = count();
        return remembered(base.slice(0, start) + utf8() + base.slice(base.length - end));
      }
      case JOINED_TEXT: {
        const parts = count();
        let text = "";
        for (let index = 0; index < parts; index += 1) text += readText(byte(), undefined);
        return remembered(text);
      }
      case TEXT:
        return remembered(utf8());
      case ESCAPED_TEXT:
        return remembered(JSON.parse(utf8()) as string);
      default:
        throw new Error(`Compact message has an unknown tag ${tag}`);
    }
  };

  const readObject = (tag: number, previous: unknown): JsonObject => {
    let base: JsonObject | undefined;
    if (tag === CHANGED_RECORD) {
      base = memory.record(readText(byte(), undefined));
      if (base === undefined) throw new Error("Compact message changes an unknown record");
    } else if (tag === CHANGED_OBJECT) {
      if (!isObject(previous)) throw new Error("Compact message changes a missing object");
      base = previous;
    }
    const layout = count();
    let keys: ReadonlyArray<string>;
    if (layout === LAYOUT_OF_BASE) {
      if (base === undefined) throw new Error("Compact message has no layout");
      keys = Object.keys(base);
    } else if (layout === LAYOUT_INLINE) {
      keys = Array.from({ length: count() }, () => readText(byte(), undefined));
    } else {
      keys = memory.layoutAt(layout - LAYOUT_KNOWN);
    }
    const key = layoutKeys(keys);
    if (layout === LAYOUT_INLINE) memory.rememberLayout(keys, key);
    if (tag === LIKE_LAST_OBJECT) {
      base = memory.lastOfLayout(key);
      if (base === undefined) throw new Error("Compact message changes a missing object");
    }
    const masks =
      base === undefined ? undefined : Array.from({ length: Math.ceil(keys.length / 8) }, byte);
    const value: JsonObject = {};
    for (const [index, name] of keys.entries()) {
      const old = base !== undefined && Object.hasOwn(base, name) ? base[name] : undefined;
      const changed = masks === undefined || (masks[index >> 3]! >> (index & 7)) & 1;
      const item = changed ? read(byte(), old) : old;
      if (name === "__proto__") {
        Object.defineProperty(value, name, {
          value: item,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        value[name] = item;
      }
    }
    memory.rememberObject(value, key);
    return value;
  };

  const read = (tag: number, previous: unknown): unknown => {
    if (tag >= SMALL_INTEGER && tag < SMALL_INTEGER + SMALL_INTEGERS) return tag - SMALL_INTEGER;
    switch (tag) {
      case NULL:
        return null;
      case TRUE:
        return true;
      case FALSE:
        return false;
      case SAME:
        return previous;
      case INTEGER:
        return count();
      case NEGATIVE_INTEGER:
        return -count();
      case NUMBER_ABOVE:
        return (previous as number) + count();
      case NUMBER_BELOW:
        return (previous as number) - count();
      case FLOAT: {
        const start = position;
        position += 8;
        return new DataView(bytes.buffer, bytes.byteOffset + start, 8).getFloat64(0, true);
      }
      case ARRAY: {
        const olds = Array.isArray(previous) ? previous : [];
        const size = count();
        const value: Array<unknown> = [];
        for (let index = 0; index < size; index += 1) value.push(read(byte(), olds[index]));
        return value;
      }
      case NEW_OBJECT:
      case CHANGED_RECORD:
      case CHANGED_OBJECT:
      case LIKE_LAST_OBJECT:
        return readObject(tag, previous);
      default:
        return readText(tag, previous);
    }
  };

  /** Moves past the size in front of a message, or returns undefined until all of it arrived. */
  const nextSize = (): number | undefined => {
    let end = position;
    while (end < bytes.length && bytes[end]! >= 128) end += 1;
    if (end >= bytes.length) return undefined;
    const start = position;
    const size = count();
    if (position + size <= bytes.length) return size;
    position = start;
    return undefined;
  };

  return (chunk) => {
    if (pending.length === 0) {
      bytes = chunk;
    } else {
      bytes = new Uint8Array(pending.length + chunk.length);
      bytes.set(pending);
      bytes.set(chunk, pending.length);
    }
    position = 0;
    const messages: Array<unknown> = [];
    let size: number | undefined;
    while ((size = nextSize()) !== undefined) {
      const end = position + size;
      messages.push(read(byte(), undefined));
      if (position !== end) throw new Error("Compact message has a wrong size");
    }
    pending = bytes.slice(position);
    return messages;
  };
}
