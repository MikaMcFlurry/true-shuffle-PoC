import { CircleCheck, CirclePause } from "lucide-preact";
import { type ComponentChildren, createContext } from "preact";
import { useContext } from "preact/hooks";
import {
	DEFAULT_SWITCHES,
	disabledMessage,
	type Feature,
	RULES,
	type Rule,
} from "../../shared/compliance";
import { switchesLine } from "../switch-text";
import { PageBar } from "./ui";

export const SwitchContext = createContext(DEFAULT_SWITCHES);

/** Keep disabled screens unmounted, including their effects and cached answers. */
export function FeatureGate({
	feature,
	children,
	page,
	fallback,
}: {
	feature: Feature;
	children?: ComponentChildren;
	page?: string;
	fallback?: ComponentChildren;
}) {
	if (useContext(SwitchContext)[feature]) return <>{children}</>;
	if (fallback !== undefined) return <>{fallback}</>;
	const notice = (
		<p class="notice">
			<CirclePause size={18} aria-hidden="true" /> {disabledMessage(feature)}
		</p>
	);
	return page ? (
		<div class="page">
			<PageBar title={page} backTo="/mehr" />
			{notice}
		</div>
	) : (
		notice
	);
}

/** The operator's switches, folded away while everything is allowed. */
export function RuleList() {
	const flags = useContext(SwitchContext);
	const rules = Object.keys(RULES) as Rule[];
	return (
		<details class="more" id="mehr-rules" open={rules.some((key) => !flags[key])}>
			<summary class="more__summary">
				<span class="row__main">
					<span class="row__title">Regel-Schalter</span>
					<span class="row__sub">{switchesLine(flags)}</span>
				</span>
			</summary>
			<div class="more__body">
				<p>
					Diese Einstellungen gelten für alle. Nur der App-Betreiber kann sie auf dem Server ändern.
					Die Verweise zeigen, welche Regeln er dabei prüft.
				</p>
				<ul class="list">
					{rules.map((key) => {
						const rule = RULES[key];
						const Icon = flags[key] ? CircleCheck : CirclePause;
						return (
							<li class="row" key={key}>
								<Icon size={20} aria-hidden="true" />
								<span class="row__main">
									<span class="row__title">
										{rule.name} · {flags[key] ? "An" : "Aus"}
									</span>
									<span class="row__sub">{rule.reason}</span>
									<span class="row__sub">{rule.reference}</span>
								</span>
							</li>
						);
					})}
				</ul>
			</div>
		</details>
	);
}
