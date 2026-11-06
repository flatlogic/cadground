import { expect, it } from "vitest";
import { allowanceFailure } from "./allowanceFailure";

it("recognizes only explicit allowance errors and preserves unrelated provider failures", () => {
  expect(allowanceFailure({ message: 'unexpected status 402: {"error":"ai_allowance_exhausted"}' })).toContain('does not have enough');
  expect(allowanceFailure({ message: 'unexpected status 503: {"error":"ai_allowance_unavailable"}' })).toContain('could not authorize');
  for (const error of [null, {}, { message: 'invalid_api_key' }, { message: 'HTTP 402' }, { message: 'Other error mentioning ai_allowance_exhausted' }]) {
    expect(allowanceFailure(error)).toBeUndefined();
  }
});

it("recognizes the allowance code in a provider retry's additional details", () => {
  expect(allowanceFailure({ message: "Reconnecting... 1/5", additionalDetails: 'unexpected status 402: {"error":"ai_allowance_exhausted"}' })).toContain("does not have enough");
  expect(allowanceFailure({ message: "Reconnecting... 1/5", additionalDetails: "HTTP 503 upstream timeout" })).toBeUndefined();
});
