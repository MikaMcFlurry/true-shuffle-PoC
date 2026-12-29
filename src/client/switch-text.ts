/** Wording that follows the operator's switches, so no screen promises what is switched off. */

import type { Switches } from "../shared/compliance";
import { store } from "./store";

/** Without the heart, a good rating is named by what it does. */
export function heartOff(): boolean {
	return store.load.kind === "ready" && store.load.state.compliance?.favorite_heart === false;
}

export const MORE_OFTEN = "Öfter spielen";

/** What a cassette's own discoveries come from, as one clean list. */
export function discoverySources(on: { external: boolean; ai: boolean }): string {
	const asked = [...(on.external ? ["Last.fm", "Deezer"] : []), ...(on.ai ? ["einer KI"] : [])];
	const own = "mehr von Künstlern, die du magst";
	return asked.length
		? `${own}, ihre neuen Veröffentlichungen und Vorschläge von ${listed(asked)}`
		: `${own}, und ihre neuen Veröffentlichungen`;
}

function listed(items: string[]): string {
	return items.length < 2
		? (items[0] ?? "")
		: `${items.slice(0, -1).join(", ")} und ${items[items.length - 1]}`;
}

/** The operator's switches in one line. */
export function switchesLine(flags: Switches): string {
	const all = Object.values(flags);
	const off = all.filter((on) => !on).length;
	return off
		? `${off} von ${all.length} Funktionen ausgeschaltet`
		: `Alle ${all.length} Funktionen freigegeben`;
}
