import test from "node:test";
import assert from "node:assert/strict";
import { amountInUse, readAmount } from "../src/client/amount.js";

test("typed amounts read the same in every browser language", () => {
  for (const [typed, plain] of [
    ["50000", "50000"],
    ["50,000", "50000"],
    ["50.000", "50000"],
    ["50 000", "50000"],
    ["50\u00a0000", "50000"],
    ["50\u202f000", "50000"],
    ["50’000", "50000"],
    [" 1,000 ", "1000"],
    ["1,234,567", "1234567"],
    ["1.234.567", "1234567"],
    ["1,234.5", "1234.5"],
    ["1.234,5", "1234.5"],
    ["1.234.567,89", "1234567.89"],
    ["0.5", "0.5"],
    ["0,5", "0.5"],
    ["0.500", "0.500"],
    [".5", "0.5"],
    ["12.25", "12.25"],
    ["1234.567", "1234.567"],
    ["50,", "50"],
    ["-5", "-5"],
    ["", ""],
    ["  ", ""],
  ])
    assert.equal(readAmount(typed), plain, JSON.stringify(typed));
});

test("text that is not one amount stays invalid instead of becoming a number", () => {
  for (const typed of [
    "abc",
    "1,23,4",
    "1.2.3",
    "1,234,5",
    "1,2.3,4",
    ",",
    "-",
  ])
    assert.ok(Number.isNaN(Number(readAmount(typed))), typed);
});

test("the number in use is shown only when the text could mean another", () => {
  assert.equal(amountInUse("50,000", "50000"), "50000");
  assert.equal(amountInUse("0,5", "0.5"), "0.5");
  // Saved by the earlier field in a Greek or German browser: still 50 in use.
  assert.equal(amountInUse("50.000", "50.000"), "50");
  for (const plain of ["50000", "0.50", "12.25", ""])
    assert.equal(amountInUse(plain, plain), null, plain);
  assert.equal(amountInUse("abc", "abc"), null);
});
