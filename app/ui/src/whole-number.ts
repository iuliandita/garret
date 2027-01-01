// app/ui/src/whole-number.ts
// What a number field holds, for the fields that count whole days or years.
// `parseInt` reads `120.5` as 120 and `1e2` as 1, which a browser accepts both
// of, so it would save a day nobody typed.

/** The number in the field, or null when it is not a whole one. Past the safe
 *  range a number and the one after it are the same, so that is null too. */
export function wholeNumber(input: HTMLInputElement): number | null {
  const value = input.value.trim();
  const number = value === "" ? Number.NaN : Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

/** Empty, and not because the browser hides text that is no number. */
export function isBlank(input: HTMLInputElement): boolean {
  return input.value.trim() === "" && input.validity?.badInput !== true;
}
