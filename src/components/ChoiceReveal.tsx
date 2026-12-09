import { Check, X } from "lucide-react";
import type { ReactNode } from "react";
import { type Dict, countPhrase, fillTemplate } from "../i18n";
import { quizResultWithheld } from "../types";
import {
	type ChoiceTallyPayload,
	readChoiceTally,
	resultLabelsFor,
	shareOfRespondents,
} from "./Results";

// ── A multiple-choice result inside its own answer cards (REQ010, REQ013) ──
//
// On a participant's phone a multiple-choice slide draws the room's result in
// the cards the participant answered with: each card fills to its option's share
// of the people who answered and shows the percentage. A line under the cards
// names the solution and the number of answers.
//
// On a slide with a correct option the cards follow variant D2 of the round-3
// concept, and only the participant's own choice takes a colour:
//
// - **own and correct**: green fill, 3px green border, a check in a filled
//   circle, "Correct · your choice".
// - **own and wrong**: red fill, 3px red border, a cross in a filled circle,
//   "Your choice".
// - **correct, not chosen**: the grey fill and the plain border of the other
//   cards, a check in an empty ring, the quiet label "Correct", and the option
//   text in the full text colour.
// - **any other option**: the grey fill, no mark, the option text in the muted
//   colour.
//
// The option colours leave the cards at that moment, so green and red say only
// right and wrong: two of the option colours are the success and error colours
// (`--color-poll-3`, `--color-poll-6` in `src/index.css`). A slide whose author
// marked no option correct (a survey) keeps the option colours, the accent
// border on the own choice and the label "Your choice", and draws no green or
// red at all. Every mark carries a glyph and a word, so none depends on colour.
//
// A quiz question answered by picking an option (REQ054, answer mode `select`)
// draws its result in the same cards, through `quizChoiceRevealStageFor`: once
// the question is over and the deck's reveal setting allows it, the cards carry
// the D2 marks. How the answer went and what it scored is said once, in the
// line that takes the countdown's place above the cards (`QuizSlot` in
// `ParticipantSlideView.tsx`, option C of concept round 4); no solution sentence
// is drawn under a quiz's cards. A quiz answered by typing (REQ055) has no
// cards and does not use this module.
//
// What decides *whether* the result may be drawn is not restated here. The
// caller passes in the same gates the rest of the phone reads — the tally
// visibility rule the server withholds the payload by (REQ015/REQ016/REQ017,
// REQ102) and the survey's completeness (REQ003/REQ082) — and this module turns
// them into one stage. On an "all that apply" slide with a correct option the
// caller also passes whether the participant has tapped "Fertig" (variant A of
// the round-3 concept, `choiceNeedsFinish` in `ParticipantSlideView.tsx`):
// until then the stage is `choosing` and the cards show the ticks alone.

/** One option's result, as its card draws it. */
export type ChoiceRevealRow = {
	optionId: string;
	text: string;
	count: number;
	/** Percentage of the people who answered, 0–100 (REQ014). */
	share: number;
	/** `null` on a slide whose author marked no option correct (REQ013). */
	isCorrect: boolean | null;
};

/** The room's result on one choice slide, read for the cards. */
export type ChoiceReveal = {
	/** Keyed by option id, so a card finds its own row. */
	rows: Map<string, ChoiceRevealRow>;
	/** The correct options' texts in slide order; empty when none is marked. */
	correctTexts: string[];
	/** The participant's own options' texts in slide order. */
	ownTexts: string[];
	totalVotes: number;
	respondentCount: number;
	/** 1 single choice, 0 unlimited, n capped (REQ014). */
	maxSelections: number;
};

/**
 * Where a choice slide stands for this participant:
 *
 * - **`voting`**: nothing answered yet — the cards are plain answer controls.
 * - **`withheld`**: answered, and the result may not be shown yet: the
 *   presenter has not revealed it (`hidden`), the deck keeps it from the room
 *   (`private`), or the survey is not complete (`survey`). The cards show the
 *   participant's own choice and nothing about the room or the solution.
 * - **`choosing`**: answered on an "all that apply" slide with a correct
 *   option, the result may be shown, and the participant has not tapped
 *   "Fertig" yet (REQ014). The cards show the ticks and nothing about the room
 *   or the solution, so a first tick does not tell the options still missing.
 * - **`awaiting`**: answered and allowed, but no tally is in hand yet.
 * - **`unreleased`**: a quiz question whose result is not out yet — its window
 *   is still open, or its reveal setting holds the verdict back (REQ057,
 *   REQ228). The cards show the locked own answer and nothing else; the quiz's
 *   own lock line says why.
 * - **`revealed`**: the cards carry the result.
 */
export type ChoiceRevealStage =
	| { kind: "voting" }
	| { kind: "withheld"; reason: "hidden" | "private" | "survey" }
	| { kind: "choosing" }
	| { kind: "awaiting" }
	| { kind: "unreleased" }
	| { kind: "revealed"; reveal: ChoiceReveal };

/** Read the stage off the gates the phone already holds. */
export function choiceRevealStageFor({
	answered,
	finished,
	tallyVisible,
	resultsPrivate,
	surveyComplete,
	results,
	options,
	ownIds,
}: {
	/** Whether this participant holds at least one selection on the slide. */
	answered: boolean;
	/**
	 * Whether the participant has finished answering: tapped "Fertig" on a slide
	 * that asks for it (`choiceNeedsFinish`), and always `true` on any other
	 * slide, where every tap is the whole answer.
	 */
	finished: boolean;
	/** `tallyVisibleToAudience` for this slide and deck. */
	tallyVisible: boolean;
	/** Whether the effective results visibility is `private` (REQ017). */
	resultsPrivate: boolean;
	/** Whether every interactive slide of a survey is answered; true live. */
	surveyComplete: boolean;
	results: ChoiceTallyPayload;
	/** The slide's options in authored order. */
	options: readonly { id: string; text: string }[];
	ownIds: readonly string[];
}): ChoiceRevealStage {
	if (!answered) return { kind: "voting" };
	if (!tallyVisible) {
		return { kind: "withheld", reason: resultsPrivate ? "private" : "hidden" };
	}
	if (!finished) return { kind: "choosing" };
	if (!surveyComplete) return { kind: "withheld", reason: "survey" };
	if (!results) return { kind: "awaiting" };
	return { kind: "revealed", reveal: choiceRevealFor(results, options, ownIds) };
}

/**
 * The stage of a quiz question answered by picking an option (REQ054), read off
 * the gates the phone already holds for its verdict.
 *
 * The cards carry the result exactly when the quiz shows its result today:
 * once `resultReady` says the question is over and the deck's reveal setting
 * allows it (`quizResultReady` in `ParticipantSlideView.tsx`, REQ057, REQ228).
 * The own answer is not a gate: a participant who did not answer in time sees
 * the solution the rest of the room is looking at. A survey keeps the result
 * back until every slide is answered, as it does on every other slide. A tally
 * the server still sends in its withheld shape (`quizResultWithheld`, REQ215)
 * carries no counts, so the cards wait for the published one.
 *
 * A quiz is always single choice, so there is no "Fertig" here.
 */
export function quizChoiceRevealStageFor({
	resultReady,
	surveyComplete,
	results,
	options,
	ownIds,
}: {
	/** Whether the quiz's own result may be shown (`quizResultReady`). */
	resultReady: boolean;
	/** Whether every interactive slide of a survey is answered; true live. */
	surveyComplete: boolean;
	results: ChoiceTallyPayload;
	/**
	 * The slide's options in authored order. Their `isCorrect` is the fallback
	 * for a tally that still carries the running question's `null` (REQ056).
	 */
	options: readonly { id: string; text: string; isCorrect?: boolean | null }[];
	ownIds: readonly string[];
}): ChoiceRevealStage {
	if (!resultReady) return { kind: "unreleased" };
	if (!surveyComplete) return { kind: "withheld", reason: "survey" };
	if (!results || quizResultWithheld(results)) return { kind: "awaiting" };
	return {
		kind: "revealed",
		reveal: choiceRevealFor(results, options, ownIds, options),
	};
}

/**
 * The tally read into rows keyed by option id. Percentages use the same basis
 * as every other choice result: the people who answered (REQ014), so they sum
 * past 100% on an "all that apply" slide. `authored` is `readChoiceTally`'s
 * fallback for a solution the payload withholds; only the quiz passes it.
 */
export function choiceRevealFor(
	results: ChoiceTallyPayload,
	options: readonly { id: string; text: string }[],
	ownIds: readonly string[],
	authored: readonly { id: string; isCorrect?: boolean | null }[] = [],
): ChoiceReveal {
	const tally = readChoiceTally(results, [...authored]);
	const rows = new Map<string, ChoiceRevealRow>();
	for (const option of tally.options) {
		rows.set(option.id, {
			optionId: option.id,
			text: option.text,
			count: option.count,
			share: shareOfRespondents(option.count, tally.respondentCount),
			isCorrect: option.isCorrect,
		});
	}
	return {
		rows,
		correctTexts: options
			.filter((option) => rows.get(option.id)?.isCorrect === true)
			.map((option) => option.text),
		ownTexts: options
			.filter((option) => ownIds.includes(option.id))
			.map((option) => option.text),
		totalVotes: tally.totalVotes,
		respondentCount: tally.respondentCount,
		maxSelections: tally.maxSelections,
	};
}

/** A share as the deck's language writes a whole percentage ("31 %", "31%"). */
export function formatChoiceShare(share: number, dict: Pick<Dict, "locale">): string {
	return new Intl.NumberFormat(dict.locale, {
		style: "percent",
		maximumFractionDigits: 0,
	}).format(Math.round(share) / 100);
}

/**
 * How one card that carries its result is marked (REQ013, variant D2). On a
 * slide with a correct option only the own choice is coloured; `unjudged` is a
 * slide whose author marked no option correct, which keeps its option colours.
 */
export type ChoiceCardMark =
	| "correct-chosen"
	| "wrong-chosen"
	| "correct-missed"
	| "other"
	| "unjudged";

/** The mark a revealed card carries, from its row and whether it is the own choice. */
export function choiceCardMarkFor(row: ChoiceRevealRow, own: boolean): ChoiceCardMark {
	if (row.isCorrect === null) return "unjudged";
	if (row.isCorrect) return own ? "correct-chosen" : "correct-missed";
	return own ? "wrong-chosen" : "other";
}

/**
 * What a card says to a screen reader once it carries its result: the votes,
 * the share, and its marks — "12 votes, 31%, Wrong answer, your choice". The
 * vote count is here because the card has no room to draw it. "Wrong answer"
 * is said only on the own choice, where the card draws its cross.
 */
export function choiceCardDescription(
	row: ChoiceRevealRow,
	own: boolean,
	dict: Dict,
): string {
	const parts = [
		resultLabelsFor(dict).voteCount(row.count),
		formatChoiceShare(row.share, dict),
	];
	const mark = choiceCardMarkFor(row, own);
	if (mark === "correct-chosen" || mark === "correct-missed") {
		parts.push(dict.resultsCorrectAnswer);
	}
	if (mark === "wrong-chosen") parts.push(dict.choiceWrongAnswer);
	if (own) parts.push(dict.choiceYourChoice);
	return parts.join(", ");
}

/**
 * The solution line's words, split around the answers so the answers can be
 * drawn in bold: one correct option or several (REQ014). `null` when the slide
 * has no correct option (REQ013).
 */
export function choiceSolutionParts(
	correctTexts: readonly string[],
	dict: Dict,
): { before: string; answers: string; after: string } | null {
	if (correctTexts.length === 0) return null;
	const template =
		correctTexts.length === 1 ? dict.choiceSolution.one : dict.choiceSolution.other;
	const [before = "", after = ""] = template.split("{answers}");
	return { before, answers: correctTexts.join(", "), after };
}

/**
 * The one sentence the status region says when the result arrives:
 * "Vote submitted! Your choice: 37.5 °C. Correct answer: 38.0 °C." No verdict,
 * and no count — the count rises with every vote in the room, and a live region
 * holding it would speak on each one. After "Fertig" (REQ014) the sentence ends
 * with "Your answer is locked in", which the line under the cards also shows.
 */
export function choiceRevealAnnouncement(
	reveal: ChoiceReveal,
	dict: Dict,
	locked = false,
): string {
	const parts = [dict.voteSubmitted, ...choiceOutcomeSpoken(reveal, dict)];
	if (locked) parts.push(`${dict.quizAnswerLocked}.`);
	return parts.join(" ");
}

/**
 * The own choice and the solution as the status region says them: "Your
 * choice: Mercury." and "Correct answer: Mercury.", each only where there is
 * one. Shared by the choice slide's announcement above and the quiz's (REQ054),
 * which says its verdict and points first.
 */
export function choiceOutcomeSpoken(reveal: ChoiceReveal, dict: Dict): string[] {
	const parts: string[] = [];
	if (reveal.ownTexts.length > 0) {
		parts.push(
			fillTemplate(dict.choiceYourChoiceSpoken, {
				answers: reveal.ownTexts.join(", "),
			}),
		);
	}
	const solution = choiceSolutionParts(reveal.correctTexts, dict);
	if (solution) {
		parts.push(`${solution.before}${solution.answers}${solution.after}.`);
	}
	return parts;
}

/** "64 responses", or "98 responses from 52 participants" on a multi-select slide. */
export function choiceResponseCountLine(reveal: ChoiceReveal, dict: Dict): string {
	const responses = countPhrase(dict, dict.resultsResponseCount, reveal.totalVotes);
	if (reveal.maxSelections === 1) return responses;
	return `${responses} ${countPhrase(dict, dict.resultsFromParticipants, reveal.respondentCount)}`;
}

/** What the status region says while the result is withheld, or `null`. */
export function choiceWithheldMessage(
	stage: ChoiceRevealStage,
	dict: Dict,
): string | null {
	if (stage.kind !== "withheld") return null;
	if (stage.reason === "survey") return dict.completeAllToSeeResults;
	return `${dict.voteSubmitted} ${
		stage.reason === "private" ? dict.resultsPrivate : dict.resultsHidden
	}`;
}

// ── Drawing ─────────────────────────────────────────────────────

/**
 * The fill's background for one mark. A judged card fills in the green, red or
 * grey of its mark (`--color-success-fill`, `--color-error-fill`,
 * `--color-neutral-fill`); a slide with no correct option keeps the option's
 * colour mixed into the card surface (`--choice-fill-share`).
 */
export function choiceFillBackground(mark: ChoiceCardMark, optionColor: string): string {
	switch (mark) {
		case "correct-chosen":
			return "var(--color-success-fill)";
		case "wrong-chosen":
			return "var(--color-error-fill)";
		case "correct-missed":
		case "other":
			return "var(--color-neutral-fill)";
		case "unjudged":
			return `color-mix(in srgb, ${optionColor} var(--choice-fill-share), var(--color-surface-raised))`;
	}
}

/**
 * The fill behind a card's content, as wide as the option's share.
 * Decorative: the share is drawn as a number and spoken by the description.
 */
export function ChoiceFill({ share, background }: { share: number; background: string }) {
	return (
		<span
			aria-hidden="true"
			data-choice-fill=""
			className="choice-fill pointer-events-none absolute inset-y-0 left-0"
			style={{ width: `${share}%`, background }}
		/>
	);
}

/**
 * A card's share, as drawn at its right edge: Figtree with tabular figures, so
 * the numbers of the cards line up. Spoken by the description.
 */
export function ChoiceShare({ share, dict }: { share: number; dict: Dict }) {
	return (
		<span
			aria-hidden="true"
			className="min-w-[3.4ch] flex-shrink-0 whitespace-nowrap text-right text-base font-semibold tabular-nums"
		>
			{formatChoiceShare(share, dict)}
		</span>
	);
}

const BADGE_BASE =
	"choice-badge grid size-[26px] flex-shrink-0 place-items-center rounded-full";

/**
 * The 26px column at a card's left edge. Before the reveal and on a slide with
 * no correct option it holds the option's colour square; on a judged card it
 * holds the mark's glyph: a check in a filled circle on the own correct choice,
 * a cross in a filled circle on the own wrong one, a check in an empty ring on
 * a correct option nobody here chose, and nothing on the rest. Hidden from
 * screen readers: the card's description says the same.
 */
export function ChoiceCardLead({
	mark,
	color,
}: {
	/** The revealed card's mark, or `null` while the card carries no result. */
	mark: ChoiceCardMark | null;
	/** The option's colour, by its position (`POLL_COLORS`). */
	color: string;
}) {
	let glyph: ReactNode = null;
	if (mark === null || mark === "unjudged") {
		glyph = <span className="size-4 rounded-sm" style={{ background: color }} />;
	} else if (mark === "correct-chosen") {
		glyph = (
			<span data-choice-badge="correct" className={`${BADGE_BASE} bg-success text-on-success`}>
				<Check size={14} strokeWidth={3.2} />
			</span>
		);
	} else if (mark === "wrong-chosen") {
		glyph = (
			<span data-choice-badge="wrong" className={`${BADGE_BASE} bg-error text-on-error`}>
				<X size={14} strokeWidth={3.2} />
			</span>
		);
	} else if (mark === "correct-missed") {
		glyph = (
			<span
				data-choice-badge="correct-ring"
				className={`${BADGE_BASE} border-2 border-success text-success`}
			>
				<Check size={13} strokeWidth={3.2} />
			</span>
		);
	}
	return (
		<span aria-hidden="true" className="grid w-[26px] flex-shrink-0 place-items-center">
			{glyph}
		</span>
	);
}

/**
 * The words under a revealed card's option text: "Correct · your choice" on the
 * own correct choice, "Correct" on a correct option not chosen, both in the
 * success colour; "Your choice" in the text colour on the own wrong choice and
 * on the own choice of a slide with no correct option. Nothing on the rest.
 * Hidden from screen readers: the card's description says the same.
 */
export function ChoiceCardLabel({
	mark,
	own,
	dict,
}: {
	mark: ChoiceCardMark;
	own: boolean;
	dict: Dict;
}) {
	if (mark === "other" || (mark === "unjudged" && !own)) return null;
	const base = "mt-px text-[13px] leading-[1.3]";
	if (mark === "correct-chosen" || mark === "correct-missed") {
		return (
			<span
				aria-hidden="true"
				data-choice-label="correct"
				className={`${base} font-[650] text-success`}
			>
				{mark === "correct-chosen"
					? `${dict.choiceCorrectLabel} · ${dict.choiceYourChoice}`
					: dict.choiceCorrectLabel}
			</span>
		);
	}
	return (
		<span aria-hidden="true" data-choice-label="own" className={`${base} font-semibold text-text`}>
			{dict.choiceYourChoiceLabel}
		</span>
	);
}

/**
 * The border of a revealed card whose mark colours it: 3px green on the own
 * correct choice, 3px red on the own wrong one, with the padding one pixel
 * narrower so the content does not move (`.option-card` draws 2px). `null` for
 * every other card, which keeps the border the caller gives it.
 */
export function choiceVerdictFrame(
	mark: ChoiceCardMark | null,
): { borderColor: string; borderWidth: string; padding: string } | null {
	if (mark !== "correct-chosen" && mark !== "wrong-chosen") return null;
	return {
		borderColor: mark === "correct-chosen" ? "var(--color-success)" : "var(--color-error)",
		borderWidth: "3px",
		padding: "calc(1.25rem - 1px) calc(1.5rem - 1px)",
	};
}

/**
 * The tick box on an "all that apply" card (REQ014): a filled accent square
 * with a white check when ticked, an empty square in the dim colour when not.
 * Hidden from screen readers: the card's `aria-pressed` says it.
 */
export function ChoiceCheckBox({ ticked }: { ticked: boolean }) {
	return (
		<span
			aria-hidden="true"
			data-choice-checkbox={ticked ? "ticked" : "empty"}
			className={`grid size-[22px] flex-shrink-0 place-items-center rounded-[5px] border-2 ${
				ticked ? "border-accent bg-accent text-on-accent" : "border-text-dim bg-surface"
			}`}
		>
			{ticked && <Check size={14} strokeWidth={3} />}
		</span>
	);
}

/**
 * Under the cards once the result is out: the solution as a sentence, the
 * number of answers, and on an "all that apply" slide the note that the
 * percentages can sum past 100%. Outside the live region, because the count
 * changes with every vote in the room.
 */
export function ChoiceRevealSummary({
	reveal,
	dict,
}: {
	reveal: ChoiceReveal;
	dict: Dict;
}) {
	const solution = choiceSolutionParts(reveal.correctTexts, dict);
	return (
		<div data-choice-summary="" className="pt-1 text-center">
			{solution && (
				<p className="flex items-center justify-center gap-2 text-base">
					<Check size={18} aria-hidden="true" className="flex-shrink-0 text-success" />
					<span>
						{solution.before}
						<b className="font-semibold">{solution.answers}</b>
						{solution.after}
					</span>
				</p>
			)}
			<p className="mt-0.5 text-sm text-text-muted">
				{choiceResponseCountLine(reveal, dict)}
			</p>
			{reveal.maxSelections !== 1 && (
				<p className="mt-1 text-xs text-text-muted">{dict.choiceMultiShareNote}</p>
			)}
		</div>
	);
}
