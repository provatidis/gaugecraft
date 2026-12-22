import { useState } from "react";
import { amountInUse, readAmount } from "./amount.js";

/**
 * A numeric field that keeps what was typed and reports a plain number string.
 * `type="number"` reads "50,000" as 50 in browsers set to Greek or German.
 */
export function AmountInput({
  value,
  onChange,
  ...input
}: {
  value: string;
  onChange: (value: string) => void;
} & Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type"
>) {
  const [draft, setDraft] = useState(value);
  // Show the saved amount once it changes elsewhere, such as in a reset.
  const text = readAmount(draft) === value ? draft : value;
  const used = amountInUse(text, value);
  return (
    <>
      <input
        {...input}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={text}
        onChange={(e) => {
          setDraft(e.target.value);
          onChange(readAmount(e.target.value));
        }}
      />
      {used !== null && (
        <small className="amount-in-use" role="status">
          Read as {used}
        </small>
      )}
    </>
  );
}
