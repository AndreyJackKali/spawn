import { describe, expect, it } from "vitest";
import { canonical } from "../src/common";

describe("canonical punctuation budget", () => {
  it("charges container punctuation against the output budget", () => {
    // Each empty array was charged only its per-node unit, so 800,000
    // of them passed the 2,097,152-unit budget while encoding to
    // about 2,400,001 characters once brackets and commas are counted.
    expect(() => canonical(Array(800_000).fill([]))).toThrow(TypeError);
  });

  it("charges the null placeholder for omitted array values", () => {
    // An undefined element was charged one unit but materializes as
    // the four characters `null`, plus its comma: 500,000 elements
    // encode to about 2,500,001 characters.
    expect(() => canonical(Array(500_000).fill(undefined))).toThrow(
      TypeError,
    );
    expect(canonical({ b: [undefined, []], a: 1 })).toBe(
      '{"a":1,"b":[null,[]]}',
    );
  });
});
