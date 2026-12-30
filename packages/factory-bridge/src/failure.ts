import type { ReadFailure } from "@otto/core/protocol";

/** Why a read of the factory failed, in words for the owner. */
export function failureText(failure: ReadFailure): string {
	switch (failure.kind) {
		case "factory_error":
			return `the factory answered ${failure.status} ${failure.type}`;
		case "refused":
			return failure.reason;
		default:
			return "the factory can't be reached";
	}
}
