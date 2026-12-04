/**
 * A station drawn as a home-recorded mixtape cassette. Decorative: every fact it shows
 * (station name, how much of it was heard) is also printed as text nearby.
 *
 * The reels carry the station's real progress: the left reel holds what was
 * heard in this round, the right one what is still to come.
 */

import { useId, useLayoutEffect, useRef } from "preact/hooks";
import type { StationSummary } from "../../shared/api";
import { LABEL_W, type LabelLine, labelLayout } from "./cassette-label";

/** Label stripe colours, one per station; "Alles" gets the classic red stripes too, in black. */
const SHELLS = ["red", "blue", "green", "orange", "teal", "violet"] as const;
export type Shell = (typeof SHELLS)[number] | "smoke";

export function shellOf(s: Pick<StationSummary, "id" | "kind"> | null | undefined): Shell {
	if (!s || s.kind === "all") return "smoke";
	return SHELLS[Math.abs(s.id) % SHELLS.length] ?? "red";
}

const R_MIN = 15;
const R_MAX = 33;

function reel(share: number): number {
	// Tape is an area: the radius grows with the square root of what it holds.
	return Math.sqrt(R_MIN * R_MIN + (R_MAX * R_MAX - R_MIN * R_MIN) * share);
}

/**
 * One label line. The estimate in `labelLayout` sizes it; the drawn line then
 * measures itself, once now and again when the fonts have loaded, and is
 * pinned to the label width if the font that really drew it (a fallback for
 * scripts the marker pen lacks) came out wider.
 */
function LabelText(props: { line: LabelLine | undefined; size: number; y: number | undefined }) {
	const ref = useRef<SVGTSpanElement>(null);
	const line = props.line;
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || !line) return;
		let live = true;
		const measure = () => {
			if (!live) return;
			el.removeAttribute("textLength");
			el.removeAttribute("lengthAdjust");
			let drawn = line.width;
			try {
				drawn = el.getComputedTextLength();
			} catch {
				// Not laid out (hidden): keep the estimate.
			}
			const pin = line.squeeze ? Math.min(line.width, drawn) : drawn > LABEL_W ? LABEL_W : 0;
			if (pin > 0 && drawn > pin) {
				el.setAttribute("textLength", String(pin));
				el.setAttribute("lengthAdjust", "spacingAndGlyphs");
			}
		};
		measure();
		void document.fonts?.ready.then(measure);
		return () => {
			live = false;
		};
	}, [line?.text, line?.width, line?.squeeze, props.size]);
	if (!line || props.y === undefined) return null;
	return (
		<tspan ref={ref} x="160" y={props.y} font-size={props.size}>
			{line.text}
		</tspan>
	);
}

export type ReelState = "still" | "running" | "waiting";

export function Cassette(props: {
	name: string;
	shell: Shell;
	/** Heard share of the round, 0..1, or null before the first song. */
	heard: number | null;
	reels?: ReelState;
	class?: string;
}) {
	const h = props.heard === null ? 0 : Math.max(0, Math.min(1, props.heard));
	const left = reel(h);
	const right = reel(1 - h);
	const state = props.reels ?? "still";
	const label = labelLayout(props.name);
	const clip = `cw${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
	return (
		<svg
			class={`cassette cassette--${props.shell} cassette--${state}${props.class ? ` ${props.class}` : ""}`}
			viewBox="0 0 320 200"
			aria-hidden="true"
			focusable="false"
		>
			{/* A home-recorded mixtape: smoked shell, a paper label written by hand. */}
			<rect class="cassette__shell" x="2" y="2" width="316" height="196" rx="12" />
			<rect class="cassette__rim" x="9" y="9" width="302" height="182" rx="8" />
			<circle class="cassette__screw" cx="15" cy="15" r="3.5" />
			<circle class="cassette__screw" cx="305" cy="15" r="3.5" />
			<circle class="cassette__screw" cx="15" cy="185" r="3.5" />
			<circle class="cassette__screw" cx="305" cy="185" r="3.5" />
			<rect class="cassette__label" x="22" y="12" width="276" height="124" rx="4" />
			<rect class="cassette__band" x="22" y="12" width="276" height="7" rx="2" />
			<g class="cassette__rules">
				<path d="M30 84H70M30 100H70M30 116H70M250 84H290M250 100H290M250 116H290" />
			</g>
			<rect class="cassette__side" x="250" y="66" width="16" height="14" rx="1" />
			<text class="cassette__side-letter" x="258" y="77" text-anchor="middle">
				A
			</text>
			<text class="cassette__name" transform="rotate(-1.2 160 40)" text-anchor="middle">
				<LabelText line={label.lines[0]} size={label.size} y={label.baselines[0]} />
				<LabelText line={label.lines[1]} size={label.size} y={label.baselines[1]} />
			</text>
			<clipPath id={clip}>
				<rect x="78" y="66" width="164" height="62" rx="8" />
			</clipPath>
			<rect class="cassette__window" x="78" y="66" width="164" height="62" rx="8" />
			<g class="cassette__tape" clip-path={`url(#${clip})`}>
				<circle cx="122" cy="97" r={left} />
				<circle cx="198" cy="97" r={right} />
			</g>
			<path class="cassette__glint" d="M86 72H234" />
			<g class="cassette__hub cassette__hub--l">
				<circle cx="122" cy="97" r="10" />
				<path d="M122 92V88M126.3 94.5L129.8 92.5M126.3 99.5L129.8 101.5M122 102V106M117.7 99.5L114.2 101.5M117.7 94.5L114.2 92.5" />
			</g>
			<g class="cassette__hub cassette__hub--r">
				<circle cx="198" cy="97" r="10" />
				<path d="M198 92V88M202.3 94.5L205.8 92.5M202.3 99.5L205.8 101.5M198 102V106M193.7 99.5L190.2 101.5M193.7 94.5L190.2 92.5" />
			</g>
			<path class="cassette__foot" d="M62 198l12-44h172l12 44" />
			<circle class="cassette__hole" cx="102" cy="180" r="6" />
			<circle class="cassette__hole" cx="218" cy="180" r="6" />
			<rect class="cassette__pad" x="146" y="172" width="28" height="10" rx="2" />
		</svg>
	);
}
