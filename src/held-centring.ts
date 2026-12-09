import {
	type CSSProperties,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { quizAnswerModeFor, type Slide } from "./types";

// ── A centred column, held where it first settled ─────────────
//
// The participant screen centres its column vertically (`.participant-view` in
// `index.css`). A centred column moves whenever its height changes: content
// that grows below the cards pushes the question and the cards up by half the
// growth. On an option quiz (REQ054) that happens exactly when the window
// closes, because the cards gain their D2 marks and the lines under them change
// (option C of concept round 4). Measured in a browser before this module, the
// first card moved up by 17px at 375 × 667 with four options and by 7px at
// 1440 × 900, although the slot above the cards kept its height.
//
// So while a slide that asks for it is on screen, the column is centred once,
// on the slide's first layout, and then held at that top edge: the view keeps
// the same padding above the column and stops centring it. Content that grows
// afterwards grows downwards. A new slide, a change of the window's width, or
// an image in the column that finishes loading centres the column again and
// holds the new position.

/** The column's top edge inside the view, for one slide. */
type HeldTop = { key: string; top: number };

/**
 * The view's style while the column is held: aligned to the top, with the
 * padding above it that centring had given it. `undefined` leaves the view's
 * own centring in force.
 */
export function heldCentringStyle(
	held: HeldTop | null,
	holdKey: string | null,
): CSSProperties | undefined {
	if (holdKey === null || held === null || held.key !== holdKey) return undefined;
	return { justifyContent: "flex-start", paddingTop: `${held.top}px` };
}

/**
 * Which slides hold their column: an option quiz (REQ054), keyed by the slide,
 * so the next slide is centred afresh. `null` for every other slide, which
 * keeps the view's ordinary centring.
 */
export function centringHoldKeyFor(
	slide: Pick<Slide, "id" | "type" | "quizAnswerMode"> | null | undefined,
): string | null {
	if (!slide || slide.type !== "quiz") return null;
	return quizAnswerModeFor(slide) === "select" ? slide.id : null;
}

/**
 * Hold a centred column where it first settled while `holdKey` stays the same.
 * Attach `viewRef` to the centring view and `columnRef` to the column, and put
 * `viewStyle` on the view.
 */
export function useHeldCentring(holdKey: string | null): {
	viewRef: RefObject<HTMLDivElement | null>;
	columnRef: RefObject<HTMLDivElement | null>;
	viewStyle: CSSProperties | undefined;
} {
	const viewRef = useRef<HTMLDivElement | null>(null);
	const columnRef = useRef<HTMLDivElement | null>(null);
	const [held, setHeld] = useState<HeldTop | null>(null);

	// A change of the window's width centres the column again: the held padding
	// was right for the old layout. A height-only resize does not, because a
	// mobile browser fires one whenever its toolbar collapses on scroll, and
	// re-centring then would move the cards under the reader's thumb.
	// An image in the column that finishes loading (the question's picture,
	// drawn without a reserved height) centres it again too: the first
	// measurement was taken while the image was still 0px tall.
	useEffect(() => {
		if (holdKey === null) return;
		let width = window.innerWidth;
		const releaseOnWidth = () => {
			if (window.innerWidth === width) return;
			width = window.innerWidth;
			setHeld(null);
		};
		const releaseOnImage = (event: Event) => {
			const target = event.target;
			if (target instanceof HTMLImageElement && columnRef.current?.contains(target)) {
				setHeld(null);
			}
		};
		window.addEventListener("resize", releaseOnWidth);
		document.addEventListener("load", releaseOnImage, true);
		return () => {
			window.removeEventListener("resize", releaseOnWidth);
			document.removeEventListener("load", releaseOnImage, true);
		};
	}, [holdKey]);

	// Measured after the centred layout and before the browser paints it, so
	// the switch from centring to holding is never seen.
	useLayoutEffect(() => {
		if (holdKey === null || held?.key === holdKey) return;
		const view = viewRef.current;
		const column = columnRef.current;
		if (!view || !column) return;
		const top =
			column.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientTop;
		setHeld({ key: holdKey, top });
	});

	return { viewRef, columnRef, viewStyle: heldCentringStyle(held, holdKey) };
}
