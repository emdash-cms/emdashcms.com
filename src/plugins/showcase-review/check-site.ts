/**
 * Checks a site submitted to the showcase: is it live, does https work, and does it run EmDash.
 *
 * The reviewing-showcase-submissions agent skill runs the same checks from the command line
 * (.agents/skills/reviewing-showcase-submissions/scripts/showcase.mjs). Keep the two in step.
 */

import type { HttpAccess } from "emdash";

export interface SiteCheck {
	reachable: boolean;
	httpStatus: number | null;
	/** The https version of an http submission, when it works. */
	suggestedUrl: string | null;
	emdash: "yes" | "maybe" | "no";
	/** What the EmDash verdict rests on, in words a reviewer can check. */
	evidence: string[];
	error: string | null;
}

const TIMEOUT_MS = 15_000;
const USER_AGENT = "EmDash showcase review (+https://emdashcms.com/showcase)";

/** Looks for EmDash's runtime Server-Timing entries, /_emdash/ in the page, and an admin that asks visitors to sign in. */
export async function checkSite(raw: string, http: HttpAccess): Promise<SiteCheck> {
	const result: SiteCheck = {
		reachable: false,
		httpStatus: null,
		suggestedUrl: null,
		emdash: "no",
		evidence: [],
		error: null,
	};
	const submitted = parseHttpUrl(raw);
	if (!submitted) {
		result.error = "The submitted URL isn't an http(s) URL.";
		return result;
	}

	const candidates = [submitted];
	/* Sites are listed over https where they can be, so an http submission tries https first. */
	if (submitted.protocol === "http:") {
		const secure = new URL(submitted.href);
		secure.protocol = "https:";
		candidates.unshift(secure);
	}

	let live: URL | null = null;
	for (const candidate of candidates) {
		try {
			const res = await http.fetch(candidate.href, {
				redirect: "follow",
				headers: { "User-Agent": USER_AGENT },
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			/* The note describes the last attempt, so an earlier attempt's error doesn't linger. */
			result.httpStatus = res.status;
			result.error = null;
			if (!res.ok) continue;
			/* After redirects, so the admin probe goes to the host that actually serves the site. */
			live = new URL(res.url || candidate.href);
			if (candidate.href !== submitted.href) result.suggestedUrl = candidate.href;
			if ((res.headers.get("server-timing") ?? "").includes('desc="Runtime init"')) {
				result.evidence.push("Server-Timing has EmDash's runtime entries");
			}
			if ((await res.text()).includes("/_emdash/")) result.evidence.push("The page references /_emdash/");
			break;
		} catch (error) {
			result.httpStatus = null;
			result.error = error instanceof Error ? error.message : String(error);
		}
	}
	if (!live) return result;
	result.reachable = true;
	result.error = null;

	try {
		const admin = await http.fetch(new URL("/_emdash/admin", live).href, {
			redirect: "manual",
			headers: { "User-Agent": USER_AGENT },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const location = admin.headers.get("location") ?? "";
		if (location.includes("/_emdash/admin/login")) result.evidence.push("/_emdash/admin redirects to EmDash's sign-in");
		else if (location.includes("cloudflareaccess.com")) result.evidence.push("/_emdash/admin is behind Cloudflare Access");
		else if (admin.ok) result.evidence.push("/_emdash/admin responds");
	} catch {
		/* A missing or slow admin route is not evidence either way. */
	}

	const strong = result.evidence.some((item) => !item.startsWith("The page references"));
	result.emdash = strong ? "yes" : result.evidence.length > 0 ? "maybe" : "no";
	return result;
}

function parseHttpUrl(value: string): URL | null {
	try {
		const url = new URL(value.trim());
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}
