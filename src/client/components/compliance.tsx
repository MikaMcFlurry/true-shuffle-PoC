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
import { PageBar, Section } from "./ui";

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

export function RuleList() {
	const flags = useContext(SwitchContext);
	return (
		<Section title="Regel-Schalter" id="mehr-rules">
			<p class="section__lead">
				Diese Einstellungen gelten für alle. Nur der App-Betreiber kann sie auf dem Server ändern.
				Die Verweise zeigen, welche Regeln er dabei prüft.
			</p>
			<ul class="list">
				{(Object.keys(RULES) as Rule[]).map((key) => {
					const rule = RULES[key];
					const Icon = flags[key] ? CircleCheck : CirclePause;
					return (
						<li class="row" key={key}>
							<Icon size={20} aria-hidden="true" />
							<div class="row__main">
								<strong>
									{rule.name} · {flags[key] ? "An" : "Aus"}
								</strong>
								<p>{rule.reason}</p>
								<small>{rule.reference}</small>
							</div>
						</li>
					);
				})}
			</ul>
		</Section>
	);
}
