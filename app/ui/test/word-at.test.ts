// app/ui/test/word-at.test.ts
import { describe, expect, test } from "bun:test";
import { isOneWord, wordAround } from "../src/word-at";

describe("wordAround", () => {
  test("the caret inside a word answers the whole word", () => {
    expect(wordAround("Say, Carahlo!", 7)).toEqual({ from: 5, to: 12, text: "Carahlo" });
  });

  test("the caret just after a word answers it, which is where typing leaves the caret", () => {
    expect(wordAround("Say, Carahlo!", 12)?.text).toBe("Carahlo");
    expect(wordAround("Carahlo", 7)?.text).toBe("Carahlo");
  });

  test("the caret between two separators answers nothing", () => {
    expect(wordAround("one  two", 4)).toBeNull();
    expect(wordAround("", 0)).toBeNull();
  });

  test("an apostrophe inside a name stays in the word and a trailing quote does not", () => {
    expect(wordAround("O'Neil's", 3)?.text).toBe("O'Neil's");
    expect(wordAround("d\u2019Artagnan", 4)?.text).toBe("d\u2019Artagnan");
    expect(wordAround("'quoted'", 2)?.text).toBe("quoted");
  });

  test("a letter outside the basic range is part of the word", () => {
    const name = "\u{20bb7}\u7530";
    for (const caret of [0, 1, 2, 3]) {
      expect(wordAround(name, caret)).toEqual({ from: 0, to: 3, text: name });
    }
    expect(wordAround(`a ${name}\u{20bb7} b`, 7)?.text).toBe(`${name}\u{20bb7}`);
    expect(wordAround("\u{20bb7}'s", 4)?.text).toBe("\u{20bb7}'s");
    expect(wordAround("\u{1f600}", 2)).toBeNull();
    expect(isOneWord(name)).toBe(true);
  });

  test("a hyphen and a digit end a word, letters with marks do not", () => {
    expect(wordAround("half-remembered", 2)?.text).toBe("half");
    expect(wordAround("half-remembered", 9)?.text).toBe("remembered");
    expect(wordAround("Ma\u0308dchen", 3)?.text).toBe("Ma\u0308dchen");
    expect(wordAround("abc123", 1)?.text).toBe("abc");
  });
});

describe("isOneWord", () => {
  test("one word, with the trailing space a double-click brings, is one word", () => {
    expect(isOneWord("Carahlo")).toBe(true);
    expect(isOneWord("Carahlo ")).toBe(true);
  });

  test("two words, a word with punctuation, or nothing is not", () => {
    expect(isOneWord("two words")).toBe(false);
    expect(isOneWord("Carahlo!")).toBe(false);
    expect(isOneWord("  ")).toBe(false);
  });
});

test("the mark an emoji carries is no part of the word beside it", () => {
  const text = "\u2764\ufe0fAlice";
  for (const caret of [2, 4, text.length]) expect(wordAround(text, caret)?.text).toBe("Alice");
  expect(wordAround("\u2764\ufe0f", 2)).toBeNull();
  expect(wordAround("cafe\u0301s", 5)?.text).toBe("cafe\u0301s");
});
