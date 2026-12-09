/**
 * A quiz question answered by picking an option (REQ054, answer mode `select`)
 * on the phone, as option C of concept round 4 draws it.
 *
 * Before the question is over the slot above the cards holds the countdown,
 * the cards show the locked own answer and nothing about the room or the
 * solution, and a question with no running deadline says under the controls
 * how many answers are in. Once it is over and the deck's reveal setting
 * allows it, the verdict and its points take the countdown's place in the same
 * fixed-height slot, the cards carry the fill, the percentage and the D2 marks,
 * and the running total and the room's score line stand under them. No
 * solution sentence, no "Live-Ergebnisse" chart, no toast. A quiz answered by
 * typing (REQ055) is unchanged.
 *
 * Rendered to static markup with React's server renderer, which needs no DOM
 * and runs no effects: the phone is drawn from its props, so the scorecard is
 * handed in as `initialScorecard` instead of fetched.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PresentationSchema } from "../../server/schemas";
import { getDict } from "../i18n";
import type { Presentation, Slide } from "../types";
import { type ChoiceRevealStage, quizChoiceRevealStageFor } from "./ChoiceReveal";
import {
	ChoiceOptionCard,
	choiceCardState,
	drawsQuizAnswersPendingBelowControls,
	drawsRoomResultsBelowControls,
	ParticipantSlideView,
	QUIZ_SLOT_CLASS,
	QUIZ_VERDICT_POINTS_SIZE,
	QUIZ_VERDICT_WORD_SIZE,
	QuizSlot,
	voteRaisesToast,
} from "./ParticipantSlideView";

const de = getDict("de");

/** The participant's copy of the slide; Merkur is correct. */
const PLANET_SLIDE: Slide = {
	id: "planet",
	type: "quiz",
	question: "Welcher Planet ist der Sonne am nächsten?",
	timeLimit: 20,
	options: [
		{ id: "mars", text: "Mars", isCorrect: false },
		{ id: "mercury", text: "Merkur", isCorrect: true },
		{ id: "venus", text: "Venus", isCorrect: false },
		{ id: "jupiter", text: "Jupiter", isCorrect: false },
	],
};

const PLANET_OPTIONS = PLANET_SLIDE.options ?? [];

/** 10 answers, published once the question is over. */
const PLANET_TALLY = {
	type: "quiz",
	totalVotes: 10,
	respondentCount: 10,
	maxSelections: 1,
	scoring: {
		answeredCount: 10,
		correctCount: 5,
		totalPoints: 4000,
		maxPoints: 1000,
		averagePoints: 400,
		correctShare: 0.5,
	},
	options: [
		{ id: "mars", text: "Mars", count: 2, isCorrect: false },
		{ id: "mercury", text: "Merkur", count: 5, isCorrect: true },
		{ id: "venus", text: "Venus", count: 3, isCorrect: false },
		{ id: "jupiter", text: "Jupiter", count: 0, isCorrect: false },
	],
};

/** The same tally while the question runs, as the server withholds it (REQ215). */
const WITHHELD_TALLY = {
	...PLANET_TALLY,
	scoring: {
		...PLANET_TALLY.scoring,
		correctCount: null,
		totalPoints: null,
		averagePoints: null,
		correctShare: null,
	},
	options: PLANET_TALLY.options.map((option) => ({
		...option,
		count: null,
		isCorrect: null,
	})),
};

const readyGates = {
	resultReady: true,
	surveyComplete: true,
	results: PLANET_TALLY,
	options: PLANET_OPTIONS,
};

/** Every card of the planet quiz, as the phone draws it with `ownId` locked in. */
function planetCards(stage: ChoiceRevealStage, ownId: string | null) {
	const revealed = stage.kind === "revealed" ? stage.reveal : null;
	return PLANET_OPTIONS.map((option, index) =>
		renderToStaticMarkup(
			createElement(ChoiceOptionCard, {
				text: option.text,
				color: `var(--color-poll-${index + 1})`,
				card: choiceCardState({
					optionId: option.id,
					selectedIds: ownId ? [ownId] : [],
					pendingOptionId: null,
					submitting: false,
					blockedByCap: false,
					// A quiz answer locks on the first tap, and the window's close
					// locks the cards of whoever did not answer.
					locked: true,
					carriesResult: revealed?.rows.has(option.id) ?? false,
				}),
				isMulti: false,
				isQuiz: true,
				row: revealed?.rows.get(option.id) ?? null,
				descriptionId: `card-${option.id}`,
				title: de.quizAnswerLocked,
				dict: de,
				onSelect: () => {},
			}),
		),
	);
}

/** The phone's copy of a live deck holding `slide`, its window opened at `startedAt`. */
function deckWith(slide: Slide, startedAt: string): Presentation {
	return PresentationSchema.parse({
		id: "deck",
		code: "123456",
		title: "Planeten",
		slides: [slide],
		status: "live",
		resultsVisibility: "instant",
		language: "de",
		currentSlideIndex: 0,
		slideStartedAt: { [slide.id]: startedAt },
		createdAt: "2026-12-01T09:00:00.000Z",
	}) as Presentation;
}

/**
 * The whole phone on `slide`, with `scorecard` already in hand — the record of
 * the own answer and, once the server releases it, the verdict (REQ228).
 */
function renderPhone(
	slide: Slide,
	results: unknown,
	startedAt: string,
	scorecard: unknown = null,
) {
	return renderToStaticMarkup(
		createElement(ParticipantSlideView, {
			pres: deckWith(slide, startedAt),
			initialScorecard: scorecard,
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

/** A window that opened a minute ago, so a 20-second question is over. */
const OVER = () => new Date(Date.now() - 60_000).toISOString();
/** A window that opened just now, so the question is still running. */
const RUNNING = () => new Date().toISOString();

describe("the stage of a quiz answered by picking an option (REQ054)", () => {
	test("before the window closes there is no result, whatever tally is in hand", () => {
		const stage = quizChoiceRevealStageFor({
			...readyGates,
			resultReady: false,
			ownIds: ["venus"],
		});
		expect(stage).toEqual({ kind: "unreleased" });
		const cards = planetCards(stage, "venus").join("");
		expect(cards).not.toContain("data-choice-fill");
		expect(cards).not.toContain("data-choice-badge");
		expect(cards).not.toContain("%");
		expect(cards).not.toContain("Richtig");
		// The locked own answer is drawn as before: its option colour, no mark.
		expect(cards).toContain('aria-pressed="true"');
		expect(cards).toContain("border-color:var(--color-poll-3)");
	});

	test("a tally still in its withheld shape draws nothing (REQ215)", () => {
		expect(
			quizChoiceRevealStageFor({
				...readyGates,
				results: WITHHELD_TALLY,
				ownIds: ["venus"],
			}),
		).toEqual({ kind: "awaiting" });
		expect(
			quizChoiceRevealStageFor({ ...readyGates, results: null, ownIds: ["venus"] }),
		).toEqual({ kind: "awaiting" });
	});

	test("a survey keeps the result back until every slide is answered", () => {
		expect(
			quizChoiceRevealStageFor({
				...readyGates,
				surveyComplete: false,
				ownIds: ["venus"],
			}),
		).toEqual({ kind: "withheld", reason: "survey" });
	});

	test("once the question is over the cards carry the result", () => {
		const stage = quizChoiceRevealStageFor({ ...readyGates, ownIds: ["venus"] });
		expect(stage.kind).toBe("revealed");
		if (stage.kind !== "revealed") return;
		expect(stage.reveal.correctTexts).toEqual(["Merkur"]);
		expect(stage.reveal.rows.get("mercury")?.share).toBe(50);
	});

	test("a published tally that still reads `isCorrect: null` falls back to the slide's key", () => {
		const lagging = {
			...PLANET_TALLY,
			options: PLANET_TALLY.options.map((option) => ({ ...option, isCorrect: null })),
		};
		const stage = quizChoiceRevealStageFor({
			...readyGates,
			results: lagging,
			ownIds: ["venus"],
		});
		if (stage.kind !== "revealed") throw new Error("expected the result");
		expect(stage.reveal.rows.get("mercury")?.isCorrect).toBe(true);
	});
});

describe("the D2 result in a quiz's cards", () => {
	test("own wrong: red with a cross and 'Deine Wahl'; the solution grey with the empty ring and 'Richtig'", () => {
		const stage = quizChoiceRevealStageFor({ ...readyGates, ownIds: ["venus"] });
		const [mars, mercury, venus, jupiter] = planetCards(stage, "venus");
		expect(venus).toContain('data-choice-badge="wrong"');
		expect(venus).toContain("border-color:var(--color-error);border-width:3px");
		expect(venus).toContain("background:var(--color-error-fill)");
		expect(venus).toContain(">Deine Wahl<");
		expect(venus).toContain("30");
		expect(mercury).toContain('data-choice-badge="correct-ring"');
		expect(mercury).toContain(">Richtig<");
		expect(mercury).toContain("background:var(--color-neutral-fill)");
		expect(mercury).not.toContain("--color-success);border-width");
		// The other options: grey, muted, no mark, not faded by the lock.
		for (const other of [mars, jupiter]) {
			expect(other).toContain("background:var(--color-neutral-fill)");
			expect(other).toContain('class="text-text-muted"');
			expect(other).not.toContain("data-choice-badge");
			expect(other).not.toContain("data-choice-label");
			expect(other).not.toContain("opacity-50");
		}
		// The option colours leave the cards once the result is out.
		for (const card of [mars, mercury, venus, jupiter]) {
			expect(card).not.toContain("--color-poll-");
		}
	});

	test("own right: green with a filled check and 'Richtig · deine Wahl'", () => {
		const stage = quizChoiceRevealStageFor({ ...readyGates, ownIds: ["mercury"] });
		const [, mercury] = planetCards(stage, "mercury");
		expect(mercury).toContain('data-choice-badge="correct"');
		expect(mercury).toContain("border-color:var(--color-success);border-width:3px");
		expect(mercury).toContain("background:var(--color-success-fill)");
		expect(mercury).toContain(`>${de.choiceCorrectLabel} · ${de.choiceYourChoice}<`);
		expect(mercury).toContain("50");
	});

	test("no answer in time: the solution carries the empty ring, nothing is red or green", () => {
		const stage = quizChoiceRevealStageFor({ ...readyGates, ownIds: [] });
		const cards = planetCards(stage, null);
		expect(cards[1]).toContain('data-choice-badge="correct-ring"');
		const all = cards.join("");
		expect(all).not.toContain('data-choice-badge="correct"');
		expect(all).not.toContain('data-choice-badge="wrong"');
		expect(all).not.toContain("border-width:3px");
	});
});

/** A phone that answered Merkur in time, on the deck's third quiz question. */
const RIGHT_CARD = {
	quizCount: 3,
	totalPoints: 2153,
	maxPoints: 3000,
	slides: [
		{ slideId: "planet", answered: true, isCorrect: true, points: 836, optionId: "mercury" },
	],
};

/** A phone that answered Venus in time. */
const WRONG_CARD = {
	quizCount: 3,
	totalPoints: 1317,
	maxPoints: 3000,
	slides: [
		{ slideId: "planet", answered: true, isCorrect: false, points: 0, optionId: "venus" },
	],
};

/** A phone that answered Merkur, while the server still withholds the verdict (REQ228). */
const WITHHELD_CARD = {
	quizCount: 3,
	totalPoints: 1317,
	maxPoints: 3000,
	slides: [
		{ slideId: "planet", answered: true, isCorrect: null, points: null, optionId: "mercury" },
	],
};

/** The planet quiz with no time limit: the presenter ends it. */
const UNTIMED_SLIDE: Slide = { ...PLANET_SLIDE, timeLimit: 0 };

/** The opening tag every option quiz draws its slot with. */
const SLOT_OPEN = `<div data-quiz-slot="" class="${QUIZ_SLOT_CLASS}">`;

/** The slot's markup, from its opening tag to the first answer card under it. */
function slotOf(markup: string): string {
	const start = markup.indexOf(SLOT_OPEN);
	if (start < 0) throw new Error("no quiz slot on the phone");
	return markup.slice(start, markup.indexOf("<button", start));
}

describe("the slot above an option quiz's cards (REQ054, option C of concept round 4)", () => {
	test("the slot has one fixed height, the countdown's own", () => {
		expect(QUIZ_SLOT_CLASS.split(" ")).toContain("h-8");
		// A minimum or no height at all would let a taller verdict push the cards.
		expect(QUIZ_SLOT_CLASS).not.toContain("min-h");
		expect(QUIZ_SLOT_CLASS).not.toContain("h-auto");
	});

	test("the countdown and the verdict render into the same slot, directly above the first card", () => {
		const running = renderPhone(PLANET_SLIDE, WITHHELD_TALLY, RUNNING(), WITHHELD_CARD);
		const over = renderPhone(PLANET_SLIDE, PLANET_TALLY, OVER(), RIGHT_CARD);
		const runningSlot = slotOf(running);
		const overSlot = slotOf(over);
		expect(runningSlot).toContain('role="timer"');
		expect(runningSlot).not.toContain("data-quiz-verdict");
		expect(overSlot).toContain("data-quiz-verdict");
		expect(overSlot).not.toContain('role="timer"');
		// Everything above the slot is the same markup before and after, so the
		// slot starts at the same place and, at its fixed height, ends there too.
		expect(running.slice(0, running.indexOf(SLOT_OPEN))).toBe(
			over.slice(0, over.indexOf(SLOT_OPEN)),
		);
		// The first card follows the slot; nothing is inserted between them.
		expect(running.slice(running.indexOf(SLOT_OPEN) + runningSlot.length)).toStartWith(
			"<button",
		);
		expect(over.slice(over.indexOf(SLOT_OPEN) + overSlot.length)).toStartWith("<button");
	});

	test("the verdict is one line: no wrapping, no second row", () => {
		const markup = renderToStaticMarkup(
			createElement(QuizSlot, {
				countdown: {
					timed: true,
					expired: true,
					remainingSeconds: 0,
					remainingShare: 0,
					timeLimit: 20,
				} as Parameters<typeof QuizSlot>[0]["countdown"],
				result: { answered: false, isCorrect: null, points: 0 },
				dict: de,
			}),
		);
		expect(markup).toStartWith(SLOT_OPEN);
		expect(markup).toContain("whitespace-nowrap");
		expect(markup).toContain(`${de.quizNoAnswer}</span>`);
		expect(markup).toContain(`· +0 ${de.quizPoints}`);
		expect(markup.match(/<p /g)?.length).toBe(1);
	});

	test("on a phone narrower than 370px the verdict's type steps down, so the widest line fits 288px unclipped", () => {
		// Review NST19883: "Keine Antwort in der Zeit · +0 Punkte" was 306px at
		// 18px/14px and was clipped by the 288px column of a 320px phone.
		expect(QUIZ_VERDICT_WORD_SIZE.split(" ")).toEqual(["text-lg", "max-[370px]:text-[15px]"]);
		expect(QUIZ_VERDICT_POINTS_SIZE.split(" ")).toEqual(["text-sm", "max-[370px]:text-xs"]);
		const markup = renderToStaticMarkup(
			createElement(QuizSlot, {
				countdown: {
					timed: true,
					expired: true,
					remainingSeconds: 0,
					remainingShare: 0,
					timeLimit: 20,
				} as Parameters<typeof QuizSlot>[0]["countdown"],
				result: { answered: false, isCorrect: null, points: 0 },
				dict: getDict("it"),
			}),
		);
		expect(markup).toContain(QUIZ_VERDICT_WORD_SIZE);
		expect(markup).toContain(QUIZ_VERDICT_POINTS_SIZE);
	});

	test("an untimed quiz keeps the slot, empty until the verdict comes", () => {
		const markup = renderPhone(UNTIMED_SLIDE, WITHHELD_TALLY, RUNNING(), WITHHELD_CARD);
		expect(markup).toContain(`${SLOT_OPEN}</div><button`);
	});
});

describe("an option quiz before the question is over", () => {
	test("a timed question shows the countdown in the slot, the locked answer, no result", () => {
		const markup = renderPhone(PLANET_SLIDE, WITHHELD_TALLY, RUNNING(), WITHHELD_CARD);
		const slot = slotOf(markup);
		expect(slot).toContain('role="timer"');
		expect(slot).toMatch(/\d+s übrig/);
		expect(markup).toContain(`>${de.quizAnswerLocked}<`);
		expect(markup).toContain('aria-pressed="true"');
		expect(markup).not.toContain("data-choice-fill");
		expect(markup).not.toContain("data-quiz-verdict");
		// Nothing about the room before the end, not even the pending line: a
		// question with a running deadline says when the answers come.
		expect(markup).not.toContain(de.liveResults);
		expect(markup).not.toContain("eingegangen");
	});

	test("a question with no running deadline shows the pending line once answered", () => {
		const markup = renderPhone(UNTIMED_SLIDE, WITHHELD_TALLY, RUNNING(), WITHHELD_CARD);
		expect(markup).toContain(de.liveResults);
		expect(markup).toContain(
			"10 Antworten eingegangen — sie erscheinen, sobald die Frage vorbei ist.",
		);
		expect(markup).toContain(`>${de.quizAnswerLocked}<`);
		expect(markup).not.toContain("data-choice-fill");
		expect(markup).not.toContain("data-quiz-verdict");
	});

	test("the pending block is drawn only while the tally is withheld, and only for an option quiz", () => {
		expect(drawsQuizAnswersPendingBelowControls(PLANET_SLIDE, WITHHELD_TALLY)).toBe(true);
		expect(drawsQuizAnswersPendingBelowControls(PLANET_SLIDE, PLANET_TALLY)).toBe(false);
		expect(drawsQuizAnswersPendingBelowControls(PLANET_SLIDE, null)).toBe(false);
		expect(
			drawsQuizAnswersPendingBelowControls(
				{ type: "quiz", quizAnswerMode: "type" },
				WITHHELD_TALLY,
			),
		).toBe(false);
	});
});

describe("an option quiz once the question is over (option C of concept round 4)", () => {
	test("own right: 'Richtig! · +836 Punkte' in the slot, D2 in the cards, total and room line under them", () => {
		const markup = renderPhone(PLANET_SLIDE, PLANET_TALLY, OVER(), RIGHT_CARD);
		const slot = slotOf(markup);
		expect(slot).toContain(`<span>${de.quizCorrect}</span>`);
		expect(slot).toContain(`· +836 ${de.quizPoints}`);
		expect(slot).toContain("text-success");
		expect(slot).not.toContain(de.quizTimesUp);
		// D2 in the cards.
		expect(markup).toContain('data-choice-badge="correct"');
		expect(markup).toContain("data-choice-fill");
		// Under the cards: the running total and how the room did.
		expect(markup).toContain(`${de.quizTotalScore}: 2153 / 3000`);
		expect(markup).toContain(">5 von 10</span> richtig beantwortet · im Schnitt 400 von 1000 Punkten");
		// Said once by the status region.
		expect(markup).toContain(
			`${de.quizCorrect} +836 ${de.quizPoints}. Deine Wahl: Merkur. Richtige Antwort: Merkur.`,
		);
	});

	test("own wrong: 'Leider falsch · +0 Punkte' in the slot, the cross on the own card, the ring on the solution", () => {
		const markup = renderPhone(PLANET_SLIDE, PLANET_TALLY, OVER(), WRONG_CARD);
		const slot = slotOf(markup);
		expect(slot).toContain(`<span>${de.quizIncorrect}</span>`);
		expect(slot).toContain(`· +0 ${de.quizPoints}`);
		expect(slot).toContain("text-text-muted");
		expect(markup).toContain('data-choice-badge="wrong"');
		expect(markup).toContain('data-choice-badge="correct-ring"');
	});

	test("no solution sentence, no response count, no lock line, no chart, no 'Fertig'", () => {
		const markup = renderPhone(PLANET_SLIDE, PLANET_TALLY, OVER(), RIGHT_CARD);
		expect(markup).not.toContain("data-choice-summary");
		expect(markup).not.toContain('<b class="font-semibold">Merkur</b>');
		expect(markup).not.toContain("10 Antworten");
		expect(markup).not.toContain(`>${de.quizAnswerLocked}<`);
		expect(markup).not.toContain(de.liveResults);
		expect(markup).not.toContain(">Fertig<");
	});

	test("an untimed question, once its verdict is out, draws it in the same slot", () => {
		const card = {
			...RIGHT_CARD,
			slides: [{ ...RIGHT_CARD.slides[0], points: 1000 }],
		};
		const markup = renderPhone(UNTIMED_SLIDE, PLANET_TALLY, RUNNING(), card);
		expect(slotOf(markup)).toContain(`· +1000 ${de.quizPoints}`);
		expect(markup).toContain("data-choice-fill");
		expect(markup).not.toContain(de.liveResults);
	});

	test("the room line waits for the cards' result: a verdict without the tally draws none", () => {
		const markup = renderPhone(PLANET_SLIDE, WITHHELD_TALLY, OVER(), RIGHT_CARD);
		expect(slotOf(markup)).toContain(`<span>${de.quizCorrect}</span>`);
		expect(markup).not.toContain("richtig beantwortet");
		expect(markup).not.toContain("data-choice-fill");
	});
});

describe("the answer's confirmation", () => {
	test("an option quiz raises no toast; a typed quiz keeps it", () => {
		expect(voteRaisesToast(PLANET_SLIDE)).toBe(false);
		expect(voteRaisesToast({ type: "quiz", quizAnswerMode: "select" })).toBe(false);
		expect(voteRaisesToast({ type: "quiz", quizAnswerMode: "type" })).toBe(true);
		expect(voteRaisesToast({ type: "multiple-choice" })).toBe(false);
		expect(voteRaisesToast({ type: "word-cloud" })).toBe(true);
	});
});

describe("a quiz answered by typing is unchanged (REQ055)", () => {
	const TYPED_SLIDE: Slide = {
		id: "typed",
		type: "quiz",
		question: "Welcher Planet ist der Sonne am nächsten?",
		timeLimit: 20,
		quizAnswerMode: "type",
		// The phone's copy of the deck: the accepted answers are withheld (REQ056).
		quizAnswers: [],
		options: [],
	};
	const TYPED_TALLY = {
		type: "quiz",
		totalVotes: 3,
		respondentCount: 3,
		maxSelections: 1,
		scoring: {
			answeredCount: 3,
			correctCount: 2,
			totalPoints: 1500,
			maxPoints: 1000,
			averagePoints: 500,
			correctShare: 2 / 3,
		},
		options: [],
		typedAnswers: {
			entries: [
				{ text: "Merkur", count: 2, isCorrect: true },
				{ text: "Venus", count: 1, isCorrect: false },
			],
			accepted: ["Merkur"],
			distinctCount: 2,
			filteredCount: null,
		},
	};

	test("once it is over the 'Live-Ergebnisse' chart is drawn under the field, and no card", () => {
		const markup = renderPhone(TYPED_SLIDE, TYPED_TALLY, OVER());
		expect(markup).toContain(de.liveResults);
		expect(markup).not.toContain("data-choice-fill");
		expect(markup).not.toContain("data-choice-summary");
	});

	test("the chart under the controls stays for the typed quiz only", () => {
		expect(drawsRoomResultsBelowControls({ type: "quiz" })).toBe(false);
		expect(
			drawsRoomResultsBelowControls({ type: "quiz", quizAnswerMode: "select" }),
		).toBe(false);
		expect(
			drawsRoomResultsBelowControls({ type: "quiz", quizAnswerMode: "type" }),
		).toBe(true);
	});

	test("its countdown has no slot and its verdict stays stacked under the field", () => {
		const card = {
			...RIGHT_CARD,
			slides: [{ slideId: "typed", answered: true, isCorrect: true, points: 836, answer: "Merkur" }],
		};
		const running = renderPhone(TYPED_SLIDE, null, RUNNING(), null);
		expect(running).toContain('role="timer"');
		expect(running).not.toContain("data-quiz-slot");
		const over = renderPhone(TYPED_SLIDE, TYPED_TALLY, OVER(), card);
		expect(over).not.toContain("data-quiz-slot");
		expect(over).not.toContain("data-quiz-verdict");
		expect(over).toContain('role="timer"');
		expect(over).toContain(de.quizTimesUp);
		expect(over).toContain(`<p class="mt-1 font-mono text-sm text-text-muted">+836 ${de.quizPoints}</p>`);
		expect(over).toContain(`${de.quizTotalScore}: 2153 / 3000`);
		expect(over).toContain(de.liveResults);
	});
});
