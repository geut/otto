// The banner saying the factory can't be reached, and how old Otto's Snapshot is: what Otto says of it over its
// `FactoryReach` contract, worded here. The age is worded as Otto's Snapshot labels word it (`@otto/core/age`), from the
// Snapshot's stamp and the phone's clock, so it grows on the phone while nothing ticks on Otto's side. Pure, so Node's
// unit tests run it.
import { ageText } from "@otto/core/age";
import type { PhoneState } from "./client.ts";

/** How often the page words the age again while the banner shows: the wording changes once a minute at most. */
export const BANNER_TICK_MS = 15_000;

/**
 * The banner's text, or "" when there is none: only while Otto is linked (else the app already says Otto can't be
 * reached, and Otto's word on the factory is as old as the link) and Otto says the factory can't be reached.
 */
export function factoryText(state: Pick<PhoneState, "reach" | "factory">, now: number): string {
	const { factory } = state;
	if (state.reach !== "up" || factory === undefined || factory.reachable) return "";
	const snapshot =
		factory.snapshotAt === null ? "no Snapshot yet" : `Snapshot from ${ageText(factory.snapshotAt, now)}`;
	return `The factory can't be reached · ${snapshot}`;
}
