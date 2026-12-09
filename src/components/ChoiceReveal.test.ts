/**
 * A multiple-choice result inside its own answer cards on the phone (REQ010,
 * REQ013, REQ014).
 *
 * After voting, each card fills to its option's share and shows the percentage.
 * On a slide with a correct option the cards follow variant D2 of the round-3
 * concept: only the own choice takes a colour (green with a filled
 * check, or red with a cross), a correct option not chosen carries the quiet
 * "Richtig" with a check in an empty ring, and the rest is grey. A slide with no
 * correct option keeps its option colours. A line under the cards names the
 * solution and the number of answers. Before the presenter's reveal the own
 * card carries the accent border and nothing on a card tells the solution or
 * the distribution. On an "all that apply" slide with a correct option the
 * result waits for the participant's "Fertig", and the cards lock after it.
 *
 * Rendered to static markup with React's server renderer, which needs no DOM:
 * the card and the summary are drawn from their props, and the stage is a pure
 * function of the gates the phone holds.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PresentationSchema } from "../../server/schemas";
import { getDict, type Lang } from "../i18n";
import type { Presentation, Slide } from "../types";
import {
	type ChoiceReveal,
	ChoiceRevealSummary,
	choiceCardMarkFor,
	choiceRevealAnnouncement,
	choiceRevealFor,
	choiceRevealStageFor,
	choiceWithheldMessage,
	formatChoiceShare,
} from "./ChoiceReveal";
import {
	ChoiceFinishButton,
	ChoiceOptionCard,
	choiceCardBorderColor,
	choiceCardState,
	choiceFinished,
	choiceMultiHint,
	choiceNeedsFinish,
	drawsRoomResultsBelowControls,
	ParticipantSlideView,
	tickFinishesAtReveal,
} from "./ParticipantSlideView";

const de = getDict("de");
const en = getDict("en");

const FEVER_OPTIONS = [
	{ id: "a", text: "37,0 °C" },
	{ id: "b", text: "37,5 °C" },
	{ id: "c", text: "38,0 °C" },
	{ id: "d", text: "39,0 °C" },
];

/** 64 answers; 38,0 °C is correct. */
const FEVER_TALLY = {
	type: "multiple-choice",
	totalVotes: 64,
	respondentCount: 64,
	maxSelections: 1,
	scoring: null,
	options: [
		{ id: "a", text: "37,0 °C", count: 5, isCorrect: false },
		{ id: "b", text: "37,5 °C", count: 20, isCorrect: false },
		{ id: "c", text: "38,0 °C", count: 30, isCorrect: true },
		{ id: "d", text: "39,0 °C", count: 9, isCorrect: false },
	],
};

/** The same tally on a slide whose author marked no option correct (REQ013). */
const SURVEY_TALLY = {
	...FEVER_TALLY,
	options: FEVER_TALLY.options.map((option) => ({ ...option, isCorrect: null })),
};

const CITY_OPTIONS = [
	{ id: "k", text: "Köln" },
	{ id: "f", text: "Frankfurt am Main" },
	{ id: "b", text: "Basel" },
];

/** "All that apply": 98 selections from 52 people; Köln and Basel are correct. */
const CITY_TALLY = {
	type: "multiple-choice",
	totalVotes: 98,
	respondentCount: 52,
	maxSelections: 0,
	scoring: null,
	options: [
		{ id: "k", text: "Köln", count: 40, isCorrect: true },
		{ id: "f", text: "Frankfurt am Main", count: 20, isCorrect: false },
		{ id: "b", text: "Basel", count: 38, isCorrect: true },
	],
};

/** Every card of the fever slide, with the participant's own choice `ownId`. */
function feverCards(reveal: ChoiceReveal | null, ownId: string, dict = de) {
	return FEVER_OPTIONS.map((option, index) =>
		renderToStaticMarkup(
			createElement(ChoiceOptionCard, {
				text: option.text,
				color: `var(--color-poll-${index + 1})`,
				card: choiceCardState({
					optionId: option.id,
					selectedIds: [ownId],
					pendingOptionId: null,
					submitting: false,
					blockedByCap: false,
					locked: false,
				}),
				isMulti: false,
				isQuiz: false,
				row: reveal?.rows.get(option.id) ?? null,
				descriptionId: `card-${option.id}`,
				title: undefined,
				dict,
				onSelect: () => {},
			}),
		),
	);
}

const revealedFever = (ownId: string) =>
	choiceRevealFor(FEVER_TALLY, FEVER_OPTIONS, [ownId]);

describe("the stage a choice slide is in for one participant", () => {
	const gates = {
		answered: true,
		finished: true,
		tallyVisible: true,
		resultsPrivate: false,
		surveyComplete: true,
		results: FEVER_TALLY,
		options: FEVER_OPTIONS,
		ownIds: ["b"],
	};

	test("before an answer the cards are answer controls only", () => {
		expect(choiceRevealStageFor({ ...gates, answered: false })).toEqual({
			kind: "voting",
		});
	});

	test("before the presenter's reveal, a tally in hand is still not drawn (REQ016, REQ102)", () => {
		expect(choiceRevealStageFor({ ...gates, tallyVisible: false })).toEqual({
			kind: "withheld",
			reason: "hidden",
		});
	});

	test("a deck that keeps results from the room never fills the cards (REQ017)", () => {
		expect(
			choiceRevealStageFor({
				...gates,
				tallyVisible: false,
				resultsPrivate: true,
			}),
		).toEqual({ kind: "withheld", reason: "private" });
	});

	test("a survey keeps the result back until every slide is answered", () => {
		expect(choiceRevealStageFor({ ...gates, surveyComplete: false })).toEqual({
			kind: "withheld",
			reason: "survey",
		});
	});

	test("allowed but with no tally in hand yet, nothing is drawn", () => {
		expect(choiceRevealStageFor({ ...gates, results: null })).toEqual({
			kind: "awaiting",
		});
	});

	test("answered and allowed, the cards carry the result (REQ015)", () => {
		const stage = choiceRevealStageFor(gates);
		expect(stage.kind).toBe("revealed");
		if (stage.kind !== "revealed") return;
		expect(Math.round(stage.reveal.rows.get("c")?.share ?? 0)).toBe(47);
		expect(stage.reveal.correctTexts).toEqual(["38,0 °C"]);
		expect(stage.reveal.ownTexts).toEqual(["37,5 °C"]);
	});

	test("what the status line says while the result is withheld", () => {
		expect(choiceWithheldMessage({ kind: "withheld", reason: "hidden" }, de)).toBe(
			"Antwort gesendet! Ergebnisse ausgeblendet",
		);
		expect(
			choiceWithheldMessage({ kind: "withheld", reason: "private" }, de),
		).toBe("Antwort gesendet! Ergebnisse sind privat");
		expect(choiceWithheldMessage({ kind: "withheld", reason: "survey" }, de)).toBe(
			de.completeAllToSeeResults,
		);
		expect(choiceWithheldMessage({ kind: "voting" }, de)).toBeNull();
	});
});

describe("an answered choice card carries its result", () => {
	test("every card fills to its share and shows the percentage", () => {
		const cards = feverCards(revealedFever("b"), "b");
		const shares = ["8", "31", "47", "14"];
		cards.forEach((markup, index) => {
			expect(markup).toContain("data-choice-fill");
			expect(markup).toContain(formatChoiceShare(Number(shares[index]), de));
		});
		// Figtree with tabular figures, and no stripe along the fill.
		expect(cards[1]).toContain("font-semibold tabular-nums");
		expect(cards[1]).not.toContain("font-mono");
		expect(cards.join("")).not.toContain("border-b-4");
	});

	test("a screen reader hears the votes, the share and the marks on each card", () => {
		const [, own, correct, other] = feverCards(revealedFever("b"), "b");
		expect(own).toContain('aria-describedby="card-b"');
		expect(own).toContain(
			`<span id="card-b" hidden="">20 Stimmen, ${formatChoiceShare(31, de)}, Falsche Antwort, deine Wahl</span>`,
		);
		expect(correct).toContain(
			`30 Stimmen, ${formatChoiceShare(47, de)}, Richtige Antwort</span>`,
		);
		expect(other).toContain(`9 Stimmen, ${formatChoiceShare(14, de)}</span>`);
		// Still a button the participant can press to change the vote.
		expect(own).toContain('<button type="button" aria-pressed="true"');
		// The drawn marks and words are not read twice.
		expect(own).toMatch(/<span aria-hidden="true" data-choice-label="own"/);
		expect(own).toMatch(/<span aria-hidden="true" class="grid w-\[26px\]/);
	});

	test("before the reveal the own card carries the accent border and nothing else", () => {
		const markup = feverCards(null, "b");
		expect(markup[1]).toContain("border-color:var(--color-accent)");
		// No accent wash: the border alone marks it.
		expect(markup[1]).not.toContain("selected");
		const all = markup.join("");
		expect(all).not.toContain("data-choice-label");
		expect(all).not.toContain("data-choice-badge");
		expect(all).not.toContain("data-choice-fill");
		expect(all).not.toContain("%");
		expect(all).not.toContain("Richtig");
		expect(all).not.toContain("Wahl");
		expect(all).not.toContain("aria-describedby");
		// The option colours are still on the cards.
		FEVER_OPTIONS.forEach((_, index) => {
			expect(markup[index]).toContain(`background:var(--color-poll-${index + 1})`);
		});
	});
});

// The states of variant D2 (round-3 concept), named as the concept's
// state presets name them.
describe("variant D2: only the own choice takes a colour", () => {
	/** "Welche Zahlen sind Primzahlen?": 2 and 7 are correct, 4 people answered. */
	const PRIME_OPTIONS = [
		{ id: "two", text: "2" },
		{ id: "four", text: "4" },
		{ id: "seven", text: "7" },
		{ id: "nine", text: "9" },
	];
	const PRIME_TALLY = {
		type: "multiple-choice",
		totalVotes: 6,
		respondentCount: 4,
		maxSelections: 0,
		scoring: null,
		options: [
			{ id: "two", text: "2", count: 2, isCorrect: true },
			{ id: "four", text: "4", count: 1, isCorrect: false },
			{ id: "seven", text: "7", count: 2, isCorrect: true },
			{ id: "nine", text: "9", count: 1, isCorrect: false },
		],
	};

	function primeCards(ownIds: string[]) {
		const reveal = choiceRevealFor(PRIME_TALLY, PRIME_OPTIONS, ownIds);
		return PRIME_OPTIONS.map((option, index) =>
			renderToStaticMarkup(
				createElement(ChoiceOptionCard, {
					text: option.text,
					color: `var(--color-poll-${index + 1})`,
					card: choiceCardState({
						optionId: option.id,
						selectedIds: ownIds,
						pendingOptionId: null,
						submitting: false,
						blockedByCap: false,
						locked: false,
					}),
					isMulti: true,
					isQuiz: false,
					row: reveal.rows.get(option.id) ?? null,
					descriptionId: `card-${option.id}`,
					title: undefined,
					dict: de,
					onSelect: () => {},
				}),
			),
		);
	}

	/** What one card shows, read off its markup. */
	function cardLooks(markup: string) {
		return {
			fill: /background:var\(--color-(success|error|neutral)-fill\)/.exec(markup)?.[1] ?? "option",
			border: markup.includes("border-color:var(--color-success);border-width:3px")
				? "green-3px"
				: markup.includes("border-color:var(--color-error);border-width:3px")
					? "red-3px"
					: markup.includes("border-color:var(--color-accent)")
						? "accent"
						: "plain",
			badge: /data-choice-badge="([a-z-]+)"/.exec(markup)?.[1] ?? null,
			label: /data-choice-label="[a-z]+" class="[^"]*">([^<]+)</.exec(markup)?.[1] ?? null,
			mutedText: markup.includes('<span class="text-text-muted">'),
			optionSquare: /background:var\(--color-poll-\d\)/.test(markup),
		};
	}

	test("Falsch: the own wrong choice is red with a cross, the solution grey with the quiet 'Richtig'", () => {
		const [right, wrong, quiet, other] = feverCards(revealedFever("b"), "b").map(cardLooks);
		expect(wrong).toEqual({
			fill: "error",
			border: "red-3px",
			badge: "wrong",
			label: "Deine Wahl",
			mutedText: false,
			optionSquare: false,
		});
		expect(quiet).toEqual({
			fill: "neutral",
			border: "plain",
			badge: "correct-ring",
			label: "Richtig",
			// The option text stays in the full text colour.
			mutedText: false,
			optionSquare: false,
		});
		for (const card of [right, other]) {
			expect(card).toEqual({
				fill: "neutral",
				border: "plain",
				badge: null,
				label: null,
				mutedText: true,
				optionSquare: false,
			});
		}
	});

	test("Richtig: the own correct choice is green with a filled check and 'Richtig · deine Wahl'", () => {
		const cards = feverCards(revealedFever("c"), "c").map(cardLooks);
		expect(cards[2]).toEqual({
			fill: "success",
			border: "green-3px",
			badge: "correct",
			label: "Richtig · deine Wahl",
			mutedText: false,
			optionSquare: false,
		});
		// Exactly one card is coloured.
		for (const index of [0, 1, 3]) {
			expect(cards[index].fill).toBe("neutral");
			expect(cards[index].border).toBe("plain");
			expect(cards[index].badge).toBeNull();
		}
	});

	test("Mehrfach: teils falsch — 2 green, 4 red, 7 quiet 'Richtig', 9 grey", () => {
		const [two, four, seven, nine] = primeCards(["two", "four"]).map(cardLooks);
		expect([two.fill, two.border, two.badge, two.label]).toEqual([
			"success",
			"green-3px",
			"correct",
			"Richtig · deine Wahl",
		]);
		expect([four.fill, four.border, four.badge, four.label]).toEqual([
			"error",
			"red-3px",
			"wrong",
			"Deine Wahl",
		]);
		expect([seven.fill, seven.border, seven.badge, seven.label]).toEqual([
			"neutral",
			"plain",
			"correct-ring",
			"Richtig",
		]);
		expect([nine.fill, nine.border, nine.badge, nine.label, nine.mutedText]).toEqual([
			"neutral",
			"plain",
			null,
			null,
			true,
		]);
	});

	test("Mehrfach: eine fehlt — 2 green, 7 quiet 'Richtig', no red", () => {
		const cards = primeCards(["two"]).map(cardLooks);
		expect(cards.map((card) => card.badge)).toEqual([
			"correct",
			null,
			"correct-ring",
			null,
		]);
		expect(cards.map((card) => card.border)).toEqual([
			"green-3px",
			"plain",
			"plain",
			"plain",
		]);
		expect(cards.some((card) => card.fill === "error")).toBe(false);
	});

	test("the tick box stays on an 'all that apply' card after the reveal", () => {
		const [two, four] = primeCards(["two"]);
		expect(two).toContain('data-choice-checkbox="ticked"');
		expect(two).toContain("bg-accent text-on-accent");
		expect(four).toContain('data-choice-checkbox="empty"');
	});

	test("no correct option (survey): option colours, the accent border and 'Deine Wahl', no green or red", () => {
		const reveal = choiceRevealFor(SURVEY_TALLY, FEVER_OPTIONS, ["b"]);
		const markup = feverCards(reveal, "b");
		const cards = markup.map(cardLooks);
		expect(cards[1]).toEqual({
			fill: "option",
			border: "accent",
			badge: null,
			label: "Deine Wahl",
			mutedText: false,
			optionSquare: true,
		});
		for (const index of [0, 2, 3]) {
			expect(cards[index]).toEqual({
				fill: "option",
				border: "plain",
				badge: null,
				label: null,
				mutedText: false,
				optionSquare: true,
			});
		}
		markup.forEach((card, index) => {
			expect(card).toContain(
				`color-mix(in srgb, var(--color-poll-${index + 1}) var(--choice-fill-share)`,
			);
		});
		const all = markup.join("");
		expect(all).not.toContain("color-success");
		expect(all).not.toContain("color-error");
		expect(all).not.toContain("Richtige Antwort");
		expect(all).not.toContain("Falsche Antwort");
	});

	test("the marks follow the deck's language", () => {
		const [, wrong, quiet] = feverCards(revealedFever("b"), "b", en).map(cardLooks);
		expect(wrong.label).toBe("Your choice");
		expect(quiet.label).toBe("Correct");
		const [, , chosen] = feverCards(revealedFever("c"), "c", en).map(cardLooks);
		expect(chosen.label).toBe("Correct · your choice");
	});

	test("the mark of each card, read off its row", () => {
		const row = { optionId: "x", text: "x", count: 1, share: 10 };
		expect(choiceCardMarkFor({ ...row, isCorrect: true }, true)).toBe("correct-chosen");
		expect(choiceCardMarkFor({ ...row, isCorrect: true }, false)).toBe("correct-missed");
		expect(choiceCardMarkFor({ ...row, isCorrect: false }, true)).toBe("wrong-chosen");
		expect(choiceCardMarkFor({ ...row, isCorrect: false }, false)).toBe("other");
		expect(choiceCardMarkFor({ ...row, isCorrect: null }, true)).toBe("unjudged");
	});
});

describe("the hint above an 'all that apply' slide is in the deck's language", () => {
	test("German, with the count once something is ticked", () => {
		expect(choiceMultiHint({ limit: 0, selectedCount: 0, dict: de })).toBe(
			"Wähle alle zutreffenden aus",
		);
		expect(choiceMultiHint({ limit: 0, selectedCount: 2, dict: de })).toBe(
			"Wähle alle zutreffenden aus · 2 gewählt",
		);
		expect(choiceMultiHint({ limit: 3, selectedCount: 1, dict: de })).toBe(
			"Wähle bis zu 3 aus · 1 gewählt",
		);
	});

	test("English and French", () => {
		expect(choiceMultiHint({ limit: 0, selectedCount: 1, dict: en })).toBe(
			"Select all that apply · 1 selected",
		);
		expect(choiceMultiHint({ limit: 0, selectedCount: 2, dict: getDict("fr") })).toBe(
			"Sélectionnez toutes les réponses qui conviennent · 2 sélectionnées",
		);
	});
});

describe("the line under the cards", () => {
	const summary = (reveal: ChoiceReveal, dict = de) =>
		renderToStaticMarkup(createElement(ChoiceRevealSummary, { reveal, dict }));

	test("one correct option: 'Richtige Antwort' and the number of answers", () => {
		const markup = summary(revealedFever("b"));
		expect(markup).toContain(
			'Richtige Antwort: <b class="font-semibold">38,0 °C</b>',
		);
		expect(markup).toContain("lucide-check");
		expect(markup).toContain("64 Antworten");
	});

	test("several correct options: 'Richtige Antworten' and the head count (REQ014)", () => {
		const markup = summary(choiceRevealFor(CITY_TALLY, CITY_OPTIONS, ["k", "f"]));
		expect(markup).toContain(
			'Richtige Antworten: <b class="font-semibold">Köln, Basel</b>',
		);
		expect(markup).toContain("98 Antworten von 52 Personen");
		expect(markup).toContain(de.choiceMultiShareNote);
	});

	test("no correct option: the count alone, no solution line (REQ013)", () => {
		const markup = summary(choiceRevealFor(SURVEY_TALLY, FEVER_OPTIONS, ["b"]));
		expect(markup).not.toContain("Richtige Antwort");
		expect(markup).toContain("64 Antworten");
	});

	test("no verdict under the cards", () => {
		const markup = summary(revealedFever("b"));
		expect(markup).not.toContain(de.quizIncorrect);
		expect(markup).not.toContain(de.quizCorrect);
	});

	test("French keeps its space before the colon", () => {
		const fr = getDict("fr");
		expect(summary(revealedFever("b"), fr)).toContain(
			'Bonne réponse : <b class="font-semibold">38,0 °C</b>',
		);
	});
});

describe("what the status region says once", () => {
	test("the own choice and the solution, without a verdict or a count", () => {
		expect(choiceRevealAnnouncement(revealedFever("b"), de)).toBe(
			"Antwort gesendet! Deine Wahl: 37,5 °C. Richtige Antwort: 38,0 °C.",
		);
	});

	test("several correct options read in the plural", () => {
		expect(
			choiceRevealAnnouncement(
				choiceRevealFor(CITY_TALLY, CITY_OPTIONS, ["k", "f"]),
				de,
			),
		).toBe(
			"Antwort gesendet! Deine Wahl: Köln, Frankfurt am Main. Richtige Antworten: Köln, Basel.",
		);
	});

	test("no correct option: only the own choice", () => {
		expect(
			choiceRevealAnnouncement(
				choiceRevealFor(SURVEY_TALLY, FEVER_OPTIONS, ["b"]),
				en,
			),
		).toBe("Vote submitted! Your choice: 37,5 °C.");
	});
});

describe("a multiple-choice phone draws no results block under its cards", () => {
	test("the chart under the controls is for the other slide types, the typed quiz included", () => {
		expect(drawsRoomResultsBelowControls({ type: "multiple-choice" })).toBe(false);
		expect(drawsRoomResultsBelowControls({ type: "form" })).toBe(false);
		expect(drawsRoomResultsBelowControls({ type: "quiz" })).toBe(false);
		expect(
			drawsRoomResultsBelowControls({ type: "quiz", quizAnswerMode: "type" }),
		).toBe(true);
		expect(drawsRoomResultsBelowControls({ type: "word-cloud" })).toBe(true);
	});

	test("a live choice slide with its tally in hand shows no 'Live results' rule", () => {
		const slide: Slide = {
			id: "mc",
			type: "multiple-choice",
			question: "Ab welcher Temperatur hat ein Erwachsener Fieber?",
			options: FEVER_OPTIONS,
		};
		const pres = PresentationSchema.parse({
			id: "deck",
			code: "123456",
			title: "Fieber",
			slides: [slide],
			status: "live",
			createdAt: "2026-12-01T09:00:00.000Z",
		}) as Presentation;
		const markup = renderToStaticMarkup(
			createElement(ParticipantSlideView, {
				pres,
				slide,
				results: FEVER_TALLY,
				serverClockOffsetMs: 0,
				isSurvey: false,
				transport: {
					participantId: "phone",
					vote: async () => {},
					upvoteResponse: async () => {},
					scorecard: async () => null,
				},
				onError: () => {},
				onDeckMovedOn: () => {},
			}),
		);
		expect(markup).toContain("37,5 °C");
		expect(markup).not.toContain("Live results");
		// Nobody has answered on this phone, so no card carries the result yet.
		expect(markup).not.toContain("data-choice-fill");
		expect(markup).not.toContain("data-choice-summary");
	});
});

describe("the own choice on a multiple-choice slide carries the accent border in every state", () => {
	// Option 3 is `--color-poll-3`, the same green as `--color-success`: a wrong
	// pick on it bordered in its option colour read as right until the reveal.
	const PLANET_OPTIONS = [
		{ id: "mars", text: "Mars" },
		{ id: "mercury", text: "Merkur" },
		{ id: "venus", text: "Venus" },
		{ id: "jupiter", text: "Jupiter" },
	];
	const PLANET_TALLY = {
		type: "multiple-choice",
		totalVotes: 10,
		respondentCount: 10,
		maxSelections: 1,
		scoring: null,
		options: [
			{ id: "mars", text: "Mars", count: 2, isCorrect: false },
			{ id: "mercury", text: "Merkur", count: 5, isCorrect: true },
			{ id: "venus", text: "Venus", count: 3, isCorrect: false },
			{ id: "jupiter", text: "Jupiter", count: 0, isCorrect: false },
		],
	};
	const answeredGates = {
		answered: true,
		finished: true,
		tallyVisible: true,
		resultsPrivate: false,
		surveyComplete: true,
		results: PLANET_TALLY,
		options: PLANET_OPTIONS,
	};

	/** Every card of the planet slide in one state, drawn as the phone draws it. */
	function planetCards({
		ownIds,
		pendingOptionId = null,
		isMulti = false,
		stage,
	}: {
		ownIds: string[];
		pendingOptionId?: string | null;
		isMulti?: boolean;
		stage: ReturnType<typeof choiceRevealStageFor> | null;
	}) {
		const revealed = stage?.kind === "revealed" ? stage.reveal : null;
		return PLANET_OPTIONS.map((option, index) =>
			renderToStaticMarkup(
				createElement(ChoiceOptionCard, {
					text: option.text,
					color: `var(--color-poll-${index + 1})`,
					card: choiceCardState({
						optionId: option.id,
						selectedIds: ownIds,
						pendingOptionId,
						submitting: pendingOptionId !== null,
						blockedByCap: false,
						locked: false,
					}),
					isMulti,
					isQuiz: false,
					row: revealed?.rows.get(option.id) ?? null,
					descriptionId: `card-${option.id}`,
					title: undefined,
					dict: de,
					onSelect: () => {},
				}),
			),
		);
	}

	const STATES: Array<{
		name: string;
		cards: () => string[];
		own: string[];
		/** The own card's border; after the reveal a wrong pick is red (D2). */
		ownBorder?: string;
	}> = [
		{
			name: "while the vote is being sent",
			cards: () =>
				planetCards({ ownIds: [], pendingOptionId: "venus", stage: null }),
			own: ["venus"],
		},
		{
			name: "after the vote, results hidden until the reveal (REQ016)",
			cards: () =>
				planetCards({
					ownIds: ["venus"],
					stage: choiceRevealStageFor({
						...answeredGates,
						tallyVisible: false,
						ownIds: ["venus"],
					}),
				}),
			own: ["venus"],
		},
		{
			name: "with no audience tally (REQ017)",
			cards: () =>
				planetCards({
					ownIds: ["venus"],
					stage: choiceRevealStageFor({
						...answeredGates,
						tallyVisible: false,
						resultsPrivate: true,
						ownIds: ["venus"],
					}),
				}),
			own: ["venus"],
		},
		{
			name: "in a survey before every slide is answered",
			cards: () =>
				planetCards({
					ownIds: ["venus"],
					stage: choiceRevealStageFor({
						...answeredGates,
						surveyComplete: false,
						ownIds: ["venus"],
					}),
				}),
			own: ["venus"],
		},
		{
			name: "after the reveal",
			cards: () =>
				planetCards({
					ownIds: ["venus"],
					stage: choiceRevealStageFor({ ...answeredGates, ownIds: ["venus"] }),
				}),
			own: ["venus"],
			ownBorder: "border-color:var(--color-error);border-width:3px",
		},
		{
			name: "multiple selection before the reveal",
			cards: () =>
				planetCards({
					ownIds: ["mars", "venus"],
					isMulti: true,
					stage: choiceRevealStageFor({
						...answeredGates,
						tallyVisible: false,
						ownIds: ["mars", "venus"],
					}),
				}),
			own: ["mars", "venus"],
		},
		{
			name: "multiple selection after the reveal",
			cards: () =>
				planetCards({
					ownIds: ["mars", "venus"],
					isMulti: true,
					stage: choiceRevealStageFor({
						...answeredGates,
						ownIds: ["mars", "venus"],
					}),
				}),
			own: ["mars", "venus"],
			ownBorder: "border-color:var(--color-error);border-width:3px",
		},
	];

	for (const state of STATES) {
		test(state.name, () => {
			const cards = state.cards();
			PLANET_OPTIONS.forEach((option, index) => {
				const markup = cards[index];
				// No card on a multiple-choice slide is bordered in an option colour.
				expect(markup).not.toMatch(/border-color:var\(--color-poll-\d\)/);
				if (state.own.includes(option.id)) {
					expect(markup).toContain('aria-pressed="true"');
					expect(markup).toContain(
						state.ownBorder ?? "border-color:var(--color-accent)",
					);
				} else {
					expect(markup).not.toContain("border-color");
				}
				// Before the reveal the option colour stays on the card's colour
				// square; after it, on a slide with a correct option, it leaves.
				if (state.ownBorder) {
					expect(markup).not.toContain("--color-poll-");
				} else {
					expect(markup).toContain(`background:var(--color-poll-${index + 1})`);
				}
			});
		});
	}

	test("the own correct pick after the reveal is green, 3px", () => {
		const cards = planetCards({
			ownIds: ["mercury"],
			stage: choiceRevealStageFor({ ...answeredGates, ownIds: ["mercury"] }),
		});
		expect(cards[1]).toContain("border-color:var(--color-success);border-width:3px");
		expect(cards[1]).toContain("padding:calc(1.25rem - 1px) calc(1.5rem - 1px)");
	});

	test("the border colour itself: accent on a choice slide, the option colour on a quiz", () => {
		const color = "var(--color-poll-3)";
		expect(choiceCardBorderColor({ selected: true, isQuiz: false, color })).toBe(
			"var(--color-accent)",
		);
		expect(choiceCardBorderColor({ selected: false, isQuiz: false, color })).toBe(
			undefined,
		);
		expect(choiceCardBorderColor({ selected: true, isQuiz: true, color })).toBe(
			color,
		);
	});
});

describe("a quiz card is drawn as before", () => {
	test("its chosen card keeps the option-colour border and takes no mark or fill", () => {
		const markup = renderToStaticMarkup(
			createElement(ChoiceOptionCard, {
				text: "Mercury",
				color: "var(--color-poll-1)",
				card: choiceCardState({
					optionId: "mercury",
					selectedIds: ["mercury"],
					pendingOptionId: null,
					submitting: false,
					blockedByCap: false,
					locked: true,
				}),
				isMulti: false,
				isQuiz: true,
				row: null,
				descriptionId: "card-mercury",
				title: "Your answer is locked in",
				dict: en,
				onSelect: () => {},
			}),
		);
		expect(markup).toBe(
			'<button type="button" aria-pressed="true" aria-disabled="true" class="option-card selected " style="border-color:var(--color-poll-1)" title="Your answer is locked in">' +
				'<div class="flex items-center gap-3"><div class="w-4 h-4 rounded-sm flex-shrink-0" style="background:var(--color-poll-1)"></div>' +
				'<span class="flex-1 text-left">Mercury</span></div></button>',
		);
	});
});

describe("the new words are in every language of the dictionary", () => {
	const languages: Lang[] = ["en", "de", "fr", "es", "it", "pt", "nl"];
	for (const language of languages) {
		test(language, () => {
			const dict = getDict(language);
			expect(dict.locale).toBe(language);
			expect(dict.choiceYourChoice.length).toBeGreaterThan(0);
			expect(dict.choiceYourChoiceSpoken).toContain("{answers}");
			expect(dict.choiceSolution.one).toContain("{answers}");
			expect(dict.choiceSolution.other).toContain("{answers}");
			expect(dict.choiceMultiShareNote.length).toBeGreaterThan(0);
			expect(dict.choiceCorrectLabel.length).toBeGreaterThan(0);
			expect(dict.choiceYourChoiceLabel.length).toBeGreaterThan(0);
			expect(dict.choiceWrongAnswer.length).toBeGreaterThan(0);
			expect(dict.choiceSelectedCount.one).toContain("{count}");
			expect(dict.choiceSelectedCount.other).toContain("{count}");
			expect(dict.choiceFinish.length).toBeGreaterThan(0);
			expect(dict.choiceFinishHint.length).toBeGreaterThan(0);
		});
	}
});

describe("'Fertig' on an 'all that apply' slide with a correct option (REQ014, P2)", () => {
	// The Rhine question of the round-3 concept: Köln and Basel are correct.
	const CITY_SLIDE: Slide = {
		id: "rhein",
		type: "multiple-choice",
		question: "Welche dieser Städte liegen am Rhein?",
		allowMultiple: true,
		mcMaxSelections: 0,
		options: [
			{ id: "k", text: "Köln", isCorrect: true },
			{ id: "f", text: "Frankfurt am Main", isCorrect: false },
			{ id: "b", text: "Basel", isCorrect: true },
		],
	};
	const SINGLE_SLIDE: Slide = {
		...CITY_SLIDE,
		id: "single",
		allowMultiple: false,
		mcMaxSelections: 1,
	};
	const UNJUDGED_SLIDE: Slide = {
		...CITY_SLIDE,
		id: "unjudged",
		options: CITY_OPTIONS.map((option) => ({ ...option, isCorrect: null })),
	};

	/** The phone's copy of a live deck holding `slide`, under `resultsVisibility`. */
	function deckWith(slide: Slide, resultsVisibility = "instant"): Presentation {
		return PresentationSchema.parse({
			id: "deck",
			code: "123456",
			title: "Rhein",
			slides: [slide],
			status: "live",
			resultsVisibility,
			language: "de",
			createdAt: "2026-12-01T09:00:00.000Z",
		}) as Presentation;
	}

	function renderPhone(slide: Slide, results: unknown, resultsVisibility = "instant") {
		return renderToStaticMarkup(
			createElement(ParticipantSlideView, {
				pres: deckWith(slide, resultsVisibility),
				slide,
				results,
				serverClockOffsetMs: 0,
				isSurvey: false,
				transport: {
					participantId: "phone",
					vote: async () => {},
					upvoteResponse: async () => {},
					scorecard: async () => null,
				},
				onError: () => {},
				onDeckMovedOn: () => {},
			}),
		);
	}

	/** The stage under "Sofort" with Köln ticked, before or after "Fertig". */
	function cityStage(finishedHere: boolean, slide: Slide = CITY_SLIDE) {
		const needsFinish = choiceNeedsFinish(slide);
		return choiceRevealStageFor({
			answered: true,
			finished: choiceFinished({ needsFinish, answered: true, finishedHere }),
			tallyVisible: true,
			resultsPrivate: false,
			surveyComplete: true,
			results: CITY_TALLY,
			options: CITY_OPTIONS,
			ownIds: ["k"],
		});
	}

	/** Every card of the Rhine slide with Köln ticked, drawn as the phone draws it. */
	function cityCards(stage: ReturnType<typeof cityStage>, locked: boolean) {
		const revealed = stage.kind === "revealed" ? stage.reveal : null;
		return CITY_OPTIONS.map((option, index) =>
			renderToStaticMarkup(
				createElement(ChoiceOptionCard, {
					text: option.text,
					color: `var(--color-poll-${index + 1})`,
					card: choiceCardState({
						optionId: option.id,
						selectedIds: ["k"],
						pendingOptionId: null,
						submitting: false,
						blockedByCap: false,
						locked,
						carriesResult: revealed?.rows.has(option.id) ?? false,
					}),
					isMulti: true,
					isQuiz: false,
					row: revealed?.rows.get(option.id) ?? null,
					descriptionId: `card-${option.id}`,
					title: undefined,
					dict: de,
					onSelect: () => {},
				}),
			),
		);
	}

	test("only an 'all that apply' slide with a correct option asks for 'Fertig'", () => {
		expect(choiceNeedsFinish(CITY_SLIDE)).toBe(true);
		expect(choiceNeedsFinish(SINGLE_SLIDE)).toBe(false);
		expect(choiceNeedsFinish(UNJUDGED_SLIDE)).toBe(false);
		expect(choiceNeedsFinish({ ...CITY_SLIDE, type: "quiz" })).toBe(false);
	});

	test("after the first tick under 'Sofort' the phone shows the ticks and no solution", () => {
		const stage = cityStage(false);
		expect(stage).toEqual({ kind: "choosing" });
		expect(choiceWithheldMessage(stage, de)).toBeNull();
		const cards = cityCards(stage, false).join("");
		expect(cards).not.toContain("data-choice-fill");
		expect(cards).not.toContain("data-choice-badge");
		expect(cards).not.toContain("Richtig");
		expect(cards).not.toContain("aria-disabled");
		// The tick itself is there.
		expect(cards).toContain('data-choice-checkbox="ticked"');
	});

	test("the phone before 'Fertig': the button, inactive until a tick, its hint, and no solution", () => {
		const markup = renderPhone(CITY_SLIDE, CITY_TALLY);
		expect(markup).toContain(">Fertig</button>");
		expect(markup).toContain("Danach siehst du die Lösung und kannst nichts mehr ändern.");
		// Nothing is ticked on a freshly drawn phone: inactive, and described by
		// the line above the cards that says what to do first.
		const button = markup.match(/<button[^>]*>Fertig<\/button>/)?.[0] ?? "";
		expect(button).toContain('aria-disabled="true"');
		const describedBy = button.match(/aria-describedby="([^"]*)"/)?.[1] ?? "";
		expect(describedBy.split(" ")).toHaveLength(2);
		for (const describingId of describedBy.split(" ")) {
			expect(markup).toContain(`id="${describingId}"`);
		}
		expect(markup).toContain("Wähle alle zutreffenden aus");
		expect(markup).not.toContain("Richtige Antworten");
		expect(markup).not.toContain("data-choice-fill");
		expect(markup).not.toContain("Deine Antwort steht fest");
	});

	test("the button is active once something is ticked and no tick is on its way", () => {
		const draw = (available: boolean) =>
			renderToStaticMarkup(
				createElement(ChoiceFinishButton, {
					available,
					hintId: "hint",
					reasonId: "reason",
					dict: de,
					onFinish: () => {},
				}),
			);
		expect(draw(true)).toContain('aria-describedby="hint"');
		expect(draw(true)).not.toContain("aria-disabled");
		expect(draw(false)).toContain('aria-describedby="hint reason"');
		expect(draw(false)).toContain('aria-disabled="true"');
	});

	test("after 'Fertig' the cards carry the result and the solution, and are locked", () => {
		const stage = cityStage(true);
		expect(stage.kind).toBe("revealed");
		if (stage.kind !== "revealed") return;
		expect(stage.reveal.correctTexts).toEqual(["Köln", "Basel"]);
		const [koeln, frankfurt, basel] = cityCards(stage, true);
		for (const card of [koeln, frankfurt, basel]) {
			expect(card).toContain('aria-disabled="true"');
			expect(card).toContain("data-choice-fill");
		}
		expect(koeln).toContain('data-choice-badge="correct"');
		expect(basel).toContain('data-choice-badge="correct-ring"');
		// The lock does not fade the solution the participant missed.
		expect(basel).not.toContain("opacity-50");
		const summary = renderToStaticMarkup(
			createElement(ChoiceRevealSummary, { reveal: stage.reveal, dict: de }),
		);
		expect(summary).toContain("<b class=\"font-semibold\">Köln, Basel</b>");
		expect(choiceRevealAnnouncement(stage.reveal, de, true)).toBe(
			"Antwort gesendet! Deine Wahl: Köln. Richtige Antworten: Köln, Basel. Deine Antwort steht fest.",
		);
	});

	test("finished needs a tick: no selection is never finished", () => {
		expect(
			choiceFinished({ needsFinish: true, answered: false, finishedHere: true }),
		).toBe(false);
		expect(
			choiceFinished({ needsFinish: true, answered: true, finishedHere: false }),
		).toBe(false);
		expect(
			choiceFinished({ needsFinish: false, answered: false, finishedHere: false }),
		).toBe(true);
	});

	test("a locked card without its result is dimmed as a locked quiz card is", () => {
		const base = {
			optionId: "f",
			selectedIds: ["k"],
			pendingOptionId: null,
			submitting: false,
			blockedByCap: false,
			locked: true,
		};
		expect(choiceCardState(base).dimmed).toBe(true);
		expect(choiceCardState({ ...base, carriesResult: true }).dimmed).toBe(false);
		expect(choiceCardState({ ...base, carriesResult: true }).unavailable).toBe(true);
	});

	test("single choice is unchanged: no button, and the result with the tap", () => {
		expect(renderPhone(SINGLE_SLIDE, FEVER_TALLY)).not.toContain(">Fertig<");
		expect(cityStage(false, SINGLE_SLIDE).kind).toBe("revealed");
	});

	test("a slide with no correct option is unchanged: no button, and the result with the tick", () => {
		expect(renderPhone(UNJUDGED_SLIDE, CITY_TALLY)).not.toContain(">Fertig<");
		expect(cityStage(false, UNJUDGED_SLIDE).kind).toBe("revealed");
	});

	test("'Nach Freigabe': a tick before the reveal is finished by the reveal, one after it waits for 'Fertig'", () => {
		const tickedBefore = tickFinishesAtReveal({ tallyVisible: false, resultsPrivate: false });
		const tickedAfter = tickFinishesAtReveal({ tallyVisible: true, resultsPrivate: false });
		expect(tickedBefore).toBe(true);
		expect(tickedAfter).toBe(false);
		// The reveal arrives: the earlier tick's cards carry the result at once.
		expect(cityStage(tickedBefore).kind).toBe("revealed");
		expect(cityStage(tickedAfter).kind).toBe("choosing");
		// "Privat" has no reveal to wait for, so a tick there finishes nothing.
		expect(tickFinishesAtReveal({ tallyVisible: false, resultsPrivate: true })).toBe(false);
	});

	test("'Nach Freigabe' before the reveal and 'Privat' draw no button", () => {
		expect(renderPhone(CITY_SLIDE, null, "on-click")).not.toContain(">Fertig<");
		expect(renderPhone(CITY_SLIDE, null, "private")).not.toContain(">Fertig<");
	});
});
