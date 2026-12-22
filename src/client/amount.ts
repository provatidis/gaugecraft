const separators = /[.,]/g;
const groups = /^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/;

/**
 * Reads a typed amount the same way in every browser language and returns it in
 * the plain form `Number` accepts. A lone separator followed by exactly three
 * digits marks thousands, so "50,000" and "50.000" both mean fifty thousand.
 * Text that is not an amount is returned as typed and stays invalid.
 */
export function readAmount(text: string): string {
  const typed = text.trim();
  const compact = typed.replace(/[\s'’]/g, "");
  if (!/^[+-]?[\d.,]*\d[\d.,]*$/.test(compact)) return typed;
  const sign = compact.startsWith("-") ? "-" : "";
  const amount = compact.replace(/^[+-]/, "");
  const marks = amount.match(separators) ?? [];
  if (!marks.length) return sign + amount;
  if (groups.test(amount) && !/^0/.test(amount))
    return sign + amount.replace(separators, "");
  // Otherwise the last separator starts the decimals and can appear only once.
  const at = amount.lastIndexOf(marks.at(-1)!);
  const whole = amount.slice(0, at);
  if (/[.,]/.test(whole) && (!groups.test(whole) || whole.includes(amount[at])))
    return typed;
  const decimals = amount.slice(at + 1);
  return (
    sign +
    (whole.replace(separators, "") || "0") +
    (decimals ? "." + decimals : "")
  );
}

/** The number in use, when the text on screen could be taken for another one. */
export function amountInUse(text: string, value: string): string | null {
  const amount = Number(value);
  if (!value.trim() || !Number.isFinite(amount)) return null;
  return text.trim() !== value || /^\d{1,3}\.\d{3}$/.test(value)
    ? String(amount)
    : null;
}
