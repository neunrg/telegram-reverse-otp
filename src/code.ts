import { randomInt } from "node:crypto";

export type CodeType = "numeric" | "alphabetic" | "alphanumeric";

export interface CodeFormat {
  codeLength: number;
  codeType: CodeType;
}

// Codes with letters leave out look-alikes: I, L, O, 0 and 1.
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const ALPHABETS: Record<CodeType, string> = {
  numeric: "0123456789",
  alphabetic: LETTERS,
  alphanumeric: LETTERS + "23456789",
};
const SHAPES: Record<CodeType, RegExp> = {
  numeric: /^[0-9]+$/,
  alphabetic: /^[A-Z]+$/,
  alphanumeric: /^[A-Z0-9]+$/,
};

/**
 * The zero of each non-Latin digit set found on common keyboards: Arabic, Persian,
 * Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam,
 * Thai, Lao, Myanmar, Khmer. Each is followed by its 1-9.
 */
const ZEROS = [
  0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66,
  0x0e50, 0x0ed0, 0x1040, 0x17e0,
];

export function assertCodeFormat({ codeLength, codeType }: CodeFormat): void {
  if (!Number.isInteger(codeLength) || codeLength < 3 || codeLength > 12) {
    throw new RangeError("codeLength must be an integer between 3 and 12");
  }
  if (!Object.hasOwn(ALPHABETS, codeType)) {
    throw new TypeError('codeType must be "numeric", "alphabetic" or "alphanumeric"');
  }
}

export function generateCode({ codeLength, codeType }: CodeFormat): string {
  const alphabet = ALPHABETS[codeType];
  return Array.from({ length: codeLength }, () => alphabet[randomInt(alphabet.length)]).join("");
}

/** Undo harmless typing differences: case, spaces, dashes, full-width and non-Latin digits. */
export function normalizeCode(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\s\p{Pd}\p{Cf}]/gu, "")
    .replace(/\p{Nd}/gu, (digit) => {
      const point = digit.codePointAt(0)!;
      const zero = ZEROS.find((z) => point >= z && point <= z + 9);
      return zero === undefined ? digit : String(point - zero);
    })
    .toUpperCase();
}

/** Whether normalized text looks like a code of this format. */
export function hasCodeShape(text: string, { codeLength, codeType }: CodeFormat): boolean {
  return text.length === codeLength && SHAPES[codeType].test(text);
}
