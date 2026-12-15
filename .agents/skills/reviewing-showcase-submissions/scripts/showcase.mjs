#!/usr/bin/env node
/**
 * Lets an agent review showcase submissions on emdashcms.com and act on a maintainer's decision.
 *
 *   node showcase.mjs list [--status open|new|read|archived|all]
 *   node showcase.mjs approve <submission-id> [--featured] [--title ...] [--url ...] [--description ...]
 *                            [--category ...] [--alt ...] [--alt-dark ...] [--draft] [--dry-run]
 *                            [--allow-duplicate] [--allow-archived]
 *   node showcase.mjs reject <submission-id> --confirm
 *
 * `list` gathers everything a review needs: the submission, checks on the live site, a duplicate check
 * against the showcase, and local copies of the screenshots. `approve` creates and publishes the showcase
 * entry, then archives the submission. `reject` deletes the submission, which also deletes its uploads.
 *
 * It signs in with the maintainer's Cloudflare Access session for the admin, so it acts as them.
 * Set EMDASH_SITE to point it at another site. Results are JSON on stdout; failures exit non-zero.
 */

import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";

const SITE = (process.env.EMDASH_SITE ?? "https://emdashcms.com").replace(/\/+$/, "");
const ADMIN_URL = `${SITE}/_emdash/admin`;
const FORM_SLUG = "showcase";
const COLLECTION = "showcase";
const DESCRIPTION_MAX = 160;
const SCREENSHOT_DIR = join(tmpdir(), "emdash-showcase-review");
const SITE_TIMEOUT_MS = 15_000;
const SITE_MAX_REDIRECTS = 5;
/* Enough for any homepage's HTML. A site that streams more is cut off rather than read forever. */
const SITE_MAX_BYTES = 2 * 1024 * 1024;
/* Sites checked at once by `list`. */
const CHECK_CONCURRENCY = 4;
const USER_AGENT = "EmDash showcase review (+https://emdashcms.com/showcase)";

/**
 * @typedef {{ fieldName: string, filename: string, contentType: string, size: number, mediaId: string }} SubmissionFile
 * @typedef {{ id: string, formId: string, status: "new" | "read" | "archived", starred: boolean, notes?: string,
 *   createdAt: string, data: Record<string, unknown>, files?: SubmissionFile[] }} Submission
 * @typedef {{ id: string, filename: string, mimeType: string, width: number | null, height: number | null,
 *   storageKey: string, blurhash: string | null, dominantColor: string | null }} MediaItem
 * @typedef {{ id: string, slug: string, status: string, data: Record<string, any> }} ShowcaseEntry
 */

const [command, ...rest] = process.argv.slice(2);
const { values: flags, positionals } = parseOptions();

function parseOptions() {
	try {
		return parseArgs({
			args: rest,
			allowPositionals: true,
			options: {
				status: { type: "string" },
				featured: { type: "boolean" },
				title: { type: "string" },
				url: { type: "string" },
				description: { type: "string" },
				category: { type: "string" },
				alt: { type: "string" },
				"alt-dark": { type: "string" },
				draft: { type: "boolean" },
				"allow-duplicate": { type: "boolean" },
				"allow-archived": { type: "boolean" },
				"dry-run": { type: "boolean" },
				confirm: { type: "boolean" },
			},
		});
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}

// --- Commands ---

/** @param {string} status "open" is everything not archived yet, which is what the review page queues. */
async function list(status) {
	if (!["open", "new", "read", "archived", "all"].includes(status)) throw new Error(`Unknown status "${status}".`);
	const form = await showcaseForm();
	const [found, entries] = await Promise.all([
		listSubmissions(form.id, status === "all" || status === "open" ? undefined : status),
		listShowcase(),
	]);
	const submissions = status === "open" ? found.filter((submission) => submission.status !== "archived") : found;
	const reviews = await mapLimit(submissions, CHECK_CONCURRENCY, async (submission) => {
		const site = siteFields(submission);
		const review = {
			id: submission.id,
			submittedAt: submission.createdAt,
			status: submission.status,
			starred: submission.starred,
			notes: submission.notes ?? null,
			site,
			submitter: { name: text(submission.data.name), email: text(submission.data.email) },
		};
		/* One broken submission is reported in its own review rather than failing the whole list. */
		try {
			const [checks, screenshots] = await Promise.all([checkSite(site.url), saveScreenshots(submission)]);
			return {
				...review,
				screenshots,
				checks: { ...checks, duplicateOf: findDuplicate(entries, checks.suggestedUrl ?? site.url) },
			};
		} catch (error) {
			return { ...review, error: error instanceof Error ? error.message : String(error) };
		}
	});
	return {
		count: reviews.length,
		submissionsUrl: `${ADMIN_URL}/plugins/emdash-forms/submissions`,
		screenshotDir: SCREENSHOT_DIR,
		reviews,
	};
}

/** @param {string} id */
async function approve(id) {
	const submission = await getSubmission(id);
	if (submission.status === "archived" && !flags["allow-archived"]) {
		throw new Error(
			"This submission is already archived, so it was probably approved already. Pass --allow-archived to approve it anyway.",
		);
	}
	const site = siteFields(submission);
	const [entries, categories, checks] = await Promise.all([
		listShowcase(),
		showcaseCategories(),
		flags.url ? Promise.resolve(null) : checkSite(site.url),
	]);

	const url = flags.url ?? checks?.suggestedUrl ?? site.url;
	if (!url || !isHttpUrl(url)) throw new Error(`"${url}" is not an http(s) URL. Pass --url.`);
	const duplicate = findDuplicate(entries, url);
	if (duplicate && !flags["allow-duplicate"]) {
		throw new Error(`The showcase already lists this site as "${duplicate.slug}". Pass --allow-duplicate to add it again.`);
	}

	const title = (flags.title ?? site.title ?? "").trim();
	if (!title) throw new Error("The submission has no site name. Pass --title.");
	const description = (flags.description ?? site.description ?? "").trim();
	if (description.length > DESCRIPTION_MAX) {
		throw new Error(`The description is ${description.length} characters; the showcase allows ${DESCRIPTION_MAX}. Pass a shorter --description.`);
	}
	/* "Other", or anything the collection doesn't offer, is listed without a category. */
	const requested = flags.category ?? site.category;
	const category = requested && categories.includes(requested) ? requested : null;
	if (flags.category && !category) throw new Error(`"${flags.category}" isn't a showcase category. Use one of: ${categories.join(", ")}.`);

	const light = submission.files?.find((file) => file.fieldName === "screenshot");
	if (!light) throw new Error("The submission has no screenshot.");
	const dark = submission.files?.find((file) => file.fieldName === "screenshot_dark");
	const screenshot = imageValue(await getMedia(light.mediaId), flags.alt ?? `${title} homepage`);
	if (dark) screenshot.darkVariant = imageValue(await getMedia(dark.mediaId), flags["alt-dark"] ?? `${title} homepage in dark mode`);

	/** @type {Record<string, unknown>} */
	const data = { title, url, screenshot, featured: flags.featured === true };
	if (description) data.description = description;
	if (category) data.category = category;
	const slug = slugify(title) || slugify(new URL(url).hostname);
	const body = { data, slug, status: "draft" };
	if (flags["dry-run"]) return { dryRun: true, wouldCreate: body, thenPublish: !flags.draft, thenArchive: submission.id };

	const created = await createEntry(body, url);
	const entryId = created.id;
	const editUrl = `${ADMIN_URL}/content/${COLLECTION}/${encodeURIComponent(entryId)}`;
	if (!flags.draft) {
		try {
			await api(`content/${COLLECTION}/${encodeURIComponent(entryId)}/publish`, { method: "POST", body: {} });
		} catch (error) {
			/* The draft exists now, so running approve again would stop at the duplicate check. */
			throw new Error(`Created the draft at ${editUrl} but couldn't publish it: ${error instanceof Error ? error.message : error}`);
		}
	}

	const note = `Approved ${new Date().toISOString().slice(0, 10)} as showcase entry "${created.slug}" (${entryId}).`;
	await plugin("submissions/update", {
		id: submission.id,
		status: "archived",
		notes: submission.notes ? `${submission.notes}\n${note}` : note,
	});

	return {
		approved: true,
		entry: { id: entryId, slug: created.slug, status: flags.draft ? "draft" : "published", featured: data.featured },
		editUrl,
		submission: { id: submission.id, status: "archived" },
		submitter: { name: text(submission.data.name), email: text(submission.data.email) },
	};
}

/** @param {string} id */
async function reject(id) {
	if (!flags.confirm) {
		throw new Error("Rejecting deletes the submission and its screenshots. Re-run with --confirm once the maintainer has said to reject it.");
	}
	const submission = await getSubmission(id);
	/* The plugin deletes a submission's uploads with it, which would break an entry that uses them. */
	const mediaIds = new Set((submission.files ?? []).map((file) => file.mediaId));
	const usedBy = (await listShowcase()).find((entry) => {
		const image = entry.data.screenshot;
		return mediaIds.has(image?.id) || mediaIds.has(image?.darkVariant?.id);
	});
	if (usedBy) throw new Error(`Showcase entry "${usedBy.slug}" uses this submission's screenshot, so it can't be deleted. Archive it instead.`);
	await plugin("submissions/delete", { id: submission.id });
	return {
		rejected: true,
		deleted: submission.id,
		submitter: { name: text(submission.data.name), email: text(submission.data.email) },
	};
}

// --- Submissions ---

async function showcaseForm() {
	const { items } = await plugin("forms/list");
	const form = items.find((/** @type {{ slug: string }} */ item) => item.slug === FORM_SLUG);
	if (!form) throw new Error(`There is no "${FORM_SLUG}" form on ${SITE}.`);
	return form;
}

/**
 * @param {string} formId
 * @param {string | undefined} status
 * @returns {Promise<Submission[]>}
 */
async function listSubmissions(formId, status) {
	const submissions = [];
	let cursor;
	do {
		const page = await plugin("submissions/list", { formId, status, cursor, limit: 100 });
		submissions.push(...page.items);
		cursor = page.nextCursor ?? page.cursor ?? undefined;
	} while (cursor);
	/* Oldest first, so submissions are reviewed in the order they arrived. */
	return submissions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * @param {string} id
 * @returns {Promise<Submission>}
 */
async function getSubmission(id) {
	const result = await plugin("submissions/get", { id });
	return result.item ?? result;
}

/** @param {Submission} submission */
function siteFields(submission) {
	const { data } = submission;
	const migratedFrom = text(data.migrated_from);
	return {
		title: text(data.title),
		url: text(data.url),
		category: text(data.category),
		migratedFrom: migratedFrom === "Something else" ? (text(data.migrated_from_other) ?? migratedFrom) : migratedFrom,
		description: text(data.description),
		story: text(data.story),
	};
}

/** @param {Submission} submission */
async function saveScreenshots(submission) {
	await mkdir(SCREENSHOT_DIR, { recursive: true });
	return Promise.all(
		(submission.files ?? []).map(async (file) => {
			let media;
			let path = null;
			try {
				media = await getMedia(file.mediaId);
				const res = await fetch(mediaFileUrl(media));
				if (res.ok) {
					path = join(SCREENSHOT_DIR, `${submission.id}-${file.fieldName}${extname(media.storageKey)}`);
					await writeFile(path, Buffer.from(await res.arrayBuffer()));
				}
			} catch (error) {
				return {
					field: file.fieldName,
					mediaId: file.mediaId,
					path: null,
					error: error instanceof Error ? error.message : String(error),
				};
			}
			const { width, height } = media;
			return {
				field: file.fieldName,
				mediaId: media.id,
				path,
				width,
				height,
				is16by10: Boolean(width && height && Math.abs(width / height - 1.6) < 0.01),
				meetsSuggestedSize: Boolean(width && height && width >= 1440 && height >= 900),
			};
		}),
	);
}

// --- Showcase ---

/** @returns {Promise<ShowcaseEntry[]>} */
async function listShowcase() {
	const entries = [];
	let cursor;
	do {
		const query = new URLSearchParams({ limit: "100" });
		if (cursor) query.set("cursor", cursor);
		const page = await api(`content/${COLLECTION}?${query}`);
		entries.push(...(page.items ?? []));
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return entries;
}

/** @returns {Promise<string[]>} */
async function showcaseCategories() {
	const result = await api(`schema/collections/${COLLECTION}/fields`);
	const fields = result.items ?? result;
	const field = fields.find((/** @type {{ slug: string }} */ candidate) => candidate.slug === "category");
	return field?.validation?.options ?? [];
}

/**
 * @param {ShowcaseEntry[]} entries
 * @param {string | null} url
 */
function findDuplicate(entries, url) {
	const key = siteKey(url);
	if (!key) return null;
	const match = entries.find((entry) => siteKey(entry.data.url) === key);
	return match ? { id: match.id, slug: match.slug, status: match.status } : null;
}

/**
 * Creates the entry, adding the host to the slug if another entry already has it.
 * @param {{ data: Record<string, unknown>, slug: string, status: string }} body
 * @param {string} url
 */
async function createEntry(body, url) {
	try {
		const result = await api(`content/${COLLECTION}`, { method: "POST", body });
		return result.item ?? result;
	} catch (error) {
		if (!(error instanceof ApiError) || error.code !== "SLUG_CONFLICT") throw error;
		const slug = slugify(`${body.slug} ${new URL(url).hostname}`);
		const result = await api(`content/${COLLECTION}`, { method: "POST", body: { ...body, slug } });
		return result.item ?? result;
	}
}

// --- Media ---

/**
 * @param {string} id
 * @returns {Promise<MediaItem>}
 */
async function getMedia(id) {
	const result = await api(`media/${encodeURIComponent(id)}`);
	return result.item ?? result;
}

/** @param {MediaItem} media */
function mediaFileUrl(media) {
	return `${SITE}/_emdash/api/media/file/${media.storageKey}`;
}

/**
 * The image field's stored shape, matching what the admin's media picker saves.
 * @param {MediaItem} media
 * @param {string} alt
 * @returns {Record<string, any>}
 */
function imageValue(media, alt) {
	return {
		id: media.id,
		provider: "local",
		filename: media.filename,
		mimeType: media.mimeType,
		width: media.width,
		height: media.height,
		alt,
		meta: { storageKey: media.storageKey, caption: null, blurhash: media.blurhash, dominantColor: media.dominantColor },
	};
}

// --- Site checks ---

/**
 * Checks that the site is live and looks for EmDash: its runtime's Server-Timing entries, references to
 * /_emdash/ in the page, and an admin at /_emdash/admin that asks visitors to sign in.
 * @param {string | null} raw
 */
async function checkSite(raw) {
	const result = {
		reachable: false,
		httpStatus: /** @type {number | null} */ (null),
		finalUrl: /** @type {string | null} */ (null),
		suggestedUrl: /** @type {string | null} */ (null),
		emdash: /** @type {"yes" | "maybe" | "no"} */ ("no"),
		evidence: /** @type {string[]} */ ([]),
		error: /** @type {string | null} */ (null),
	};
	if (!raw || !isHttpUrl(raw)) {
		result.error = "The submitted URL isn't an http(s) URL.";
		return result;
	}
	const submitted = new URL(raw);
	const candidates = [submitted];
	/* Sites listed over https where they can be, so an http submission tries https first. */
	if (submitted.protocol === "http:") candidates.unshift(Object.assign(new URL(raw), { protocol: "https:" }));

	/** @type {URL | null} */
	let live = null;
	for (const candidate of candidates) {
		try {
			const { res, url } = await fetchPublic(candidate, { follow: true });
			/* The result describes the last attempt, so an earlier attempt's error doesn't linger. */
			result.httpStatus = res.status;
			result.finalUrl = url.href;
			result.error = null;
			if (!res.ok) {
				await res.body?.cancel();
				continue;
			}
			live = url;
			if (candidate.href !== submitted.href) result.suggestedUrl = candidate.href;
			const timing = res.headers.get("server-timing") ?? "";
			if (timing.includes('desc="Runtime init"')) result.evidence.push("Server-Timing has EmDash's runtime entries");
			const html = await readText(res, SITE_MAX_BYTES);
			if (html.includes("/_emdash/")) result.evidence.push("The page references /_emdash/");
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
		/* Its redirect is the evidence, so it isn't followed. */
		const { res: admin } = await fetchPublic(new URL("/_emdash/admin", live), { follow: false });
		await admin.body?.cancel();
		const location = admin.headers.get("location") ?? "";
		if (location.includes("/_emdash/admin/login")) result.evidence.push("/_emdash/admin redirects to EmDash's sign-in");
		else if (location.includes("cloudflareaccess.com")) result.evidence.push("/_emdash/admin is behind Cloudflare Access");
		else if (admin.ok) result.evidence.push("/_emdash/admin responds");
	} catch {
		/* A missing or slow admin route is not evidence either way. */
	}

	const strong = result.evidence.some((item) => !item.startsWith("The page references"));
	result.emdash = strong ? "yes" : result.evidence.length ? "maybe" : "no";
	return result;
}

/**
 * Fetches a submitted site from the maintainer's machine without letting it reach their own network.
 * Every hop, redirects included, must be http(s) and resolve only to public addresses.
 * @param {URL} start
 * @param {{ follow: boolean }} options
 * @returns {Promise<{ res: Response, url: URL }>}
 */
async function fetchPublic(start, { follow }) {
	const signal = AbortSignal.timeout(SITE_TIMEOUT_MS);
	let url = start;
	for (let hop = 0; hop <= SITE_MAX_REDIRECTS; hop++) {
		await assertPublic(url);
		const res = await fetch(url, { redirect: "manual", headers: { "User-Agent": USER_AGENT }, signal });
		const location = res.headers.get("location");
		if (!follow || res.status < 300 || res.status >= 400 || !location) return { res, url };
		await res.body?.cancel();
		url = new URL(location, url);
	}
	throw new Error(`The site redirected more than ${SITE_MAX_REDIRECTS} times.`);
}

/** @param {URL} url */
async function assertPublic(url) {
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${url.href} isn't an http(s) URL.`);
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	const local = host === "localhost" || /\.(localhost|local|internal)$/.test(host);
	const addresses = local ? [] : isIP(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address);
	if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
		throw new Error(`${url.hostname} points at a private or local address.`);
	}
}

/**
 * Reads at most `limit` bytes of a response as text, then stops the download.
 * @param {Response} res
 * @param {number} limit
 */
async function readText(res, limit) {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks = [];
	let size = 0;
	while (size < limit) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.byteLength;
	}
	await reader.cancel().catch(() => {});
	return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, limit));
}

// --- HTTP ---

class ApiError extends Error {
	/**
	 * @param {string} message
	 * @param {string | null} code EmDash's error code, such as "SLUG_CONFLICT".
	 */
	constructor(message, code) {
		super(message);
		this.code = code;
	}
}

/** @type {string | undefined} */
let cachedToken;

/** The maintainer's Access session for the admin, which EmDash maps to their account. */
function accessToken() {
	if (cachedToken) return cachedToken;
	try {
		cachedToken = execFileSync("cloudflared", ["access", "token", `-app=${ADMIN_URL}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		throw new Error(`No Cloudflare Access session for the admin. Ask the maintainer to run: cloudflared access login ${ADMIN_URL}`);
	}
	if (!cachedToken) throw new Error(`No Cloudflare Access session for the admin. Ask the maintainer to run: cloudflared access login ${ADMIN_URL}`);
	return cachedToken;
}

/**
 * @param {string} path Relative to /_emdash/api/.
 * @param {{ method?: string, body?: unknown }} [options]
 */
async function api(path, { method = "GET", body } = {}) {
	const res = await fetch(`${SITE}/_emdash/api/${path}`, {
		method,
		redirect: "manual",
		headers: {
			"cf-access-token": accessToken(),
			"X-EmDash-Request": "1",
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (res.status >= 300 && res.status < 400) {
		throw new Error(`Cloudflare Access didn't accept the session. Ask the maintainer to run: cloudflared access login ${ADMIN_URL}`);
	}
	const json = await res.json().catch(() => null);
	if (!res.ok || json?.success === false) {
		throw new ApiError(
			`${method} /_emdash/api/${path} failed (${res.status}): ${json?.error?.message ?? res.statusText}`,
			json?.error?.code ?? null,
		);
	}
	return json?.data ?? json;
}

/**
 * @param {string} route
 * @param {Record<string, unknown>} [body]
 */
function plugin(route, body = {}) {
	return api(`plugins/emdash-forms/${route}`, { method: "POST", body });
}

// --- Helpers ---

function requireId() {
	const id = positionals[0];
	if (!id) throw new Error(`Usage: showcase.mjs ${command} <submission-id>`);
	return id;
}

/** @param {unknown} value */
function text(value) {
	if (typeof value !== "string") return null;
	return value.trim() || null;
}

/** @param {string} value */
function isHttpUrl(value) {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * Loopback, private, link-local, shared (CGNAT), multicast and reserved addresses, including IPv4 written
 * inside IPv6 (::ffff:127.0.0.1, ::127.0.0.1, 64:ff9b::127.0.0.1).
 * @param {string} address
 */
function isPrivateAddress(address) {
	if (isIP(address) === 4) return isPrivateIPv4(address.split(".").map(Number));
	const groups = ipv6Groups(address);
	if (!groups) return true;
	const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
	const ipv4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) {
		/* :: and ::1 fall in here too, as 0.0.0.0 and 0.0.0.1. */
		return isPrivateIPv4(ipv4);
	}
	if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isPrivateIPv4(ipv4);
	return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00;
}

/** @param {number[]} octets */
function isPrivateIPv4([a, b, c]) {
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0 && c === 0) ||
		(a === 198 && (b === 18 || b === 19))
	);
}

/**
 * The eight 16-bit groups of an IPv6 address, or null if it doesn't parse.
 * @param {string} address
 */
function ipv6Groups(address) {
	let value = address.toLowerCase().replace(/%.*$/, "");
	const dotted = value.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
	if (dotted) {
		const [a, b, c, d] = dotted.slice(1).map(Number);
		value = `${value.slice(0, -dotted[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = value.split("::");
	if (halves.length > 2) return null;
	const parse = (/** @type {string} */ part) => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []);
	const head = parse(halves[0]);
	const tail = halves.length === 2 ? parse(halves[1]) : [];
	const gap = 8 - head.length - tail.length;
	if (halves.length === 1 ? gap !== 0 : gap < 1) return null;
	const groups = [...head, ...Array(gap).fill(0), ...tail];
	return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null;
}

/**
 * Runs `task` over `items` with at most `limit` running at once, keeping the order of `items`.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} task
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, limit, task) {
	/** @type {R[]} */
	const results = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/**
 * "example.com/blog" for any of http://www.example.com/blog/, https://example.com/blog and so on.
 * @param {unknown} url
 */
function siteKey(url) {
	if (typeof url !== "string" || !isHttpUrl(url)) return null;
	const { hostname, pathname } = new URL(url);
	return `${hostname.replace(/^www\./, "")}${pathname.replace(/\/+$/, "")}`.toLowerCase();
}

/** @param {string} value */
function slugify(value) {
	return value
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/['’]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		.replace(/-+$/, "");
}

/** @param {unknown} value */
function print(value) {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

/* Last, so the classes and bindings above exist before a command runs. */
try {
	if (command === "list") print(await list(flags.status ?? "open"));
	else if (command === "approve") print(await approve(requireId()));
	else if (command === "reject") print(await reject(requireId()));
	else fail("Usage: showcase.mjs list | approve <submission-id> | reject <submission-id> --confirm");
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
}
