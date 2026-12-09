/**
 * The participant column held where it first settled (`held-centring.ts`):
 * which slides hold it, and the view's style while they do. The measurement
 * itself needs a browser; the record of it is REQ054's update log.
 */

import { describe, expect, test } from "bun:test";
import { centringHoldKeyFor, heldCentringStyle } from "./held-centring";

describe("which slides hold the participant column", () => {
	test("an option quiz holds it, keyed by the slide", () => {
		expect(centringHoldKeyFor({ id: "q1", type: "quiz" })).toBe("q1");
		expect(centringHoldKeyFor({ id: "q1", type: "quiz", quizAnswerMode: "select" })).toBe(
			"q1",
		);
	});

	test("a typed quiz, every other slide type and no slide keep the ordinary centring", () => {
		expect(centringHoldKeyFor({ id: "q2", type: "quiz", quizAnswerMode: "type" })).toBeNull();
		expect(centringHoldKeyFor({ id: "m1", type: "multiple-choice" })).toBeNull();
		expect(centringHoldKeyFor({ id: "w1", type: "word-cloud" })).toBeNull();
		expect(centringHoldKeyFor(null)).toBeNull();
	});
});

describe("the view's style while the column is held", () => {
	test("top-aligned, with the padding centring had given the column", () => {
		expect(heldCentringStyle({ key: "q1", top: 245.5 }, "q1")).toEqual({
			justifyContent: "flex-start",
			paddingTop: "245.5px",
		});
	});

	test("nothing before the first measurement, on another slide, or on a slide that does not hold", () => {
		expect(heldCentringStyle(null, "q1")).toBeUndefined();
		expect(heldCentringStyle({ key: "q1", top: 245.5 }, "q2")).toBeUndefined();
		expect(heldCentringStyle({ key: "q1", top: 245.5 }, null)).toBeUndefined();
	});
});
