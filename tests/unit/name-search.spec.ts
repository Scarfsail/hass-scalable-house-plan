import { test, expect } from "@playwright/test";
import { matchName } from "../../src/utils/name-search";

// The cases of the same matcher in Helman's flow card, from its frontend/tests/device-search.spec.ts

/** The name with its highlighted parts in brackets, or null without a match. */
function marked(text: string, name: string, close?: boolean): string | null {
    const ranges = matchName(text, name, close);
    return ranges && ranges.reduceRight((rest, [start, end]) =>
        `${rest.slice(0, start)}[${rest.slice(start, end)}]${rest.slice(end)}`, name);
}

const EXACT: [title: string, text: string, name: string, expected: string | null][] = [
    ["case and accents, any word order", "obyv svet", "Světlo obývák", "[Svět]lo [obýv]ák"],
    ["accents typed, none in the name", "SVĚT", "Svetlo", "[Svet]lo"],
    ["an accent as a character of its own", "sve", "Světlo".normalize("NFD"), "[Svě]tlo".normalize("NFD")],
    ["after an emoji", "night", "😴 Night off", "😴 [Night] off"],
    ["overlapping words", "kit itchen", "Kitchen LED", "[Kitchen] LED"],
    ["every word is needed", "kitchen tv", "Kitchen LED", null],
    ["letters scattered across the name", "tv", "Trativod", null],
    ["a typo", "kitchne", "Kitchen", null],
];

const CLOSE: typeof EXACT = [
    ["swapped neighbours", "kitchne", "Kitchen LED", "[Kitchen] LED"],
    ["a missing letter", "kichen", "My kitchen", "My [kitchen]"],
    ["an extra letter", "lammp", "Hall lamp", "Hall [lamp]"],
    ["two differences in 7 letters", "kitxhxn", "Kitchen", null],
    ["two differences in 8 letters", "bexroxms", "Bedrooms", "[Bedrooms]"],
    ["three differences in 8 letters", "xexroxms", "Bedrooms", null],
    ["one difference in 3 letters", "fam", "Fan", null],
    ["a typo beside an exact short word", "tv kitchne", "Kitchen TV", "[Kitchen] [TV]"],
];

for (const [group, cases, close] of [["exact", EXACT, false], ["close", CLOSE, true]] as const) {
    test(`a name matches, ${group}`, () => {
        for (const [title, text, name, expected] of cases) expect(marked(text, name, close), title).toBe(expected);
    });
}
