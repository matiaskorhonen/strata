import { describe, expect, it } from "vitest";
import { modifyKey, typedWithOption } from "../../src/keys";

const CTRL = { ctrl: true, alt: false };
const ALT = { ctrl: false, alt: true };
const BOTH = { ctrl: true, alt: true };

describe("modifyKey", () => {
  it("makes control bytes of letters, whatever their case", () => {
    expect(modifyKey("w", CTRL)).toBe("\x17");
    expect(modifyKey("W", CTRL)).toBe("\x17");
    expect(modifyKey("a", CTRL)).toBe("\x01");
    expect(modifyKey("z", CTRL)).toBe("\x1a");
  });

  it("makes control bytes of the punctuation that has them", () => {
    expect(modifyKey("[", CTRL)).toBe("\x1b");
    expect(modifyKey(" ", CTRL)).toBe("\0");
    expect(modifyKey("_", CTRL)).toBe("\x1f");
    expect(modifyKey("?", CTRL)).toBe("\x7f");
  });

  it("sends other keys as they are with Ctrl", () => {
    for (const key of ["\r", "\x17", "ä", "🙂", "."]) expect(modifyKey(key, CTRL)).toBe(key);
  });

  it("puts Esc ahead of a key with Alt", () => {
    expect(modifyKey("f", ALT)).toBe("\x1bf");
    expect(modifyKey("F", ALT)).toBe("\x1bF");
    expect(modifyKey("🙂", ALT)).toBe("\x1b🙂");
    expect(modifyKey("f", BOTH)).toBe("\x1b\x06");
  });

  it("adds the modifiers to cursor keys, in either cursor mode", () => {
    expect(modifyKey("\x1b[A", CTRL)).toBe("\x1b[1;5A");
    expect(modifyKey("\x1bOD", CTRL)).toBe("\x1b[1;5D");
    expect(modifyKey("\x1b[C", ALT)).toBe("\x1b[1;3C");
    expect(modifyKey("\x1b[H", BOTH)).toBe("\x1b[1;7H");
  });

  it("doesn't apply to pastes or the terminal's own answers", () => {
    for (const data of ["ls -l", "", "\x1b[12;40R", "\x1b[?62;22c", "\x1b[I", "\x1b[O"]) {
      expect(modifyKey(data, CTRL), JSON.stringify(data)).toBeUndefined();
    }
  });
});

describe("typedWithOption", () => {
  const key = (key: string, modifiers = {}) =>
    typedWithOption({ key, altKey: true, ctrlKey: false, metaKey: false, ...modifiers });

  it("is true of what Option types", () => {
    for (const typed of ["[", "|", "@", "{", "\\", "~", "∫", "é"]) expect(key(typed), typed).toBe(true);
  });

  it("is false of letters, digits and named keys, which stay Meta keys", () => {
    for (const other of ["b", "F", "8", "ArrowLeft", "Backspace", "Dead"]) expect(key(other), other).toBe(false);
  });

  it("is false without Option, and with Ctrl or Cmd", () => {
    expect(key("[", { altKey: false })).toBe(false);
    expect(key("[", { ctrlKey: true })).toBe(false);
    expect(key("[", { metaKey: true })).toBe(false);
  });
});
