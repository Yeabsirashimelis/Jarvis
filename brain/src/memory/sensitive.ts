/**
 * Things Jarvis must never write to memory: secrets and payment details.
 * Returns why the text was rejected, or null if it is fine to keep.
 */
export function sensitiveReason(text: string): string | null {
  if (/\b(pass(word|code|phrase)|pin( code)?|cvv|cvc|otp|one[- ]time code|security code|secret key|api key|private key|seed phrase)\b/i.test(text)) {
    return "it looks like a password, PIN or secret";
  }
  for (const match of text.matchAll(/\b(?:\d[ -]?){13,19}\b/g)) {
    if (luhnValid(match[0].replace(/\D/g, ""))) return "it looks like a payment card number";
  }
  if (/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}\b/.test(text)) return "it looks like a bank account number";
  return null;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}
