/**
 * The admin's "Showcase review" page: the showcase submission queue on one screen.
 *
 * Each submission shows its screenshots, checks on the live site, and the details a maintainer may edit
 * before approving. Approving creates and publishes the Showcase entry with the submitted screenshots, then
 * archives the submission with a note. Rejecting deletes the submission, which also deletes its uploads,
 * so it is refused while a Showcase entry uses them.
 *
 * Everything runs as the signed-in maintainer through the forms plugin's admin routes and the content API.
 * The reviewing-showcase-submissions agent skill applies the same rules from the command line
 * (.agents/skills/reviewing-showcase-submissions/scripts/showcase.mjs). Keep the two in step.
 */

import type { PluginAdminExports } from "emdash";
import { apiFetch } from "emdash/plugin-utils";
import * as React from "react";
import { SHOWCASE_OPEN, SHOWCASE_SUBMIT_URL } from "../../lib/showcase";
import type { SiteCheck } from "./check-site";
import "./review.css";

const API = "/_emdash/api";
const FORM_SLUG = "showcase";
const COLLECTION = "showcase";
const DESCRIPTION_MAX = 160;
const SUGGESTED_WIDTH = 1440;
const SUGGESTED_HEIGHT = 900;

interface SubmissionFile {
	fieldName: string;
	filename: string;
	contentType: string;
	size: number;
	mediaId: string;
}

interface Submission {
	id: string;
	formId: string;
	status: "new" | "read" | "archived";
	starred: boolean;
	notes?: string;
	createdAt: string;
	data: Record<string, unknown>;
	files?: SubmissionFile[];
}

interface MediaItem {
	id: string;
	filename: string;
	mimeType: string;
	width: number | null;
	height: number | null;
	storageKey: string;
	blurhash: string | null;
	dominantColor: string | null;
}

interface ImageValue {
	id: string;
	provider: "local";
	filename: string;
	mimeType: string;
	width: number | null;
	height: number | null;
	alt: string;
	meta: { storageKey: string; caption: null; blurhash: string | null; dominantColor: string | null };
	darkVariant?: ImageValue;
}

interface ShowcaseEntry {
	id: string;
	slug: string;
	status: string;
	data: { url?: unknown; screenshot?: { id?: string; darkVariant?: { id?: string } } | null };
}

/** Fields a maintainer can change before approving. Unset fields fall back to the submission. */
interface Edits {
	title?: string;
	url?: string;
	description?: string;
	category?: string;
}

type Outcome =
	| { kind: "approved"; entryId: string; slug: string; featured: boolean }
	| { kind: "rejected" };

type CheckState = SiteCheck | "loading" | { failed: string };

class ApiError extends Error {
	constructor(
		message: string,
		readonly code: string | null,
	) {
		super(message);
	}
}

async function call<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
	const res = await apiFetch(`${API}/${path}`, {
		method,
		headers: body === undefined ? undefined : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const json = (await res.json().catch(() => null)) as {
		success?: boolean;
		data?: unknown;
		error?: { message?: string; code?: string };
	} | null;
	if (!res.ok || json?.success === false) {
		throw new ApiError(json?.error?.message ?? `Request failed (${res.status})`, json?.error?.code ?? null);
	}
	return (json?.data ?? json) as T;
}

const forms = <T,>(route: string, body: Record<string, unknown> = {}) => call<T>(`plugins/emdash-forms/${route}`, body);

// --- Submission fields ---

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function siteFields(submission: Submission) {
	const { data } = submission;
	const migratedFrom = text(data.migrated_from);
	return {
		title: text(data.title),
		url: text(data.url),
		category: text(data.category),
		migratedFrom: migratedFrom === "Something else" ? text(data.migrated_from_other) || migratedFrom : migratedFrom,
		description: text(data.description),
		story: text(data.story),
		name: text(data.name),
		email: text(data.email),
	};
}

function fileFor(submission: Submission, field: "screenshot" | "screenshot_dark") {
	return submission.files?.find((file) => file.fieldName === field) ?? null;
}

function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

/** "example.com/blog" for any of http://www.example.com/blog/, https://example.com/blog and so on. */
function siteKey(url: unknown): string | null {
	if (typeof url !== "string" || !isHttpUrl(url)) return null;
	const { hostname, pathname } = new URL(url);
	return `${hostname.replace(/^www\./, "")}${pathname.replace(/\/+$/, "")}`.toLowerCase();
}

function slugify(value: string): string {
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

/** The image field's stored shape, matching what the admin's media picker saves. */
function imageValue(media: MediaItem, alt: string): ImageValue {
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

function mediaSrc(media: MediaItem): string {
	return `${API}/media/file/${media.storageKey}`;
}

/** "Dec 4" this year and "Dec 4, 2025" before it, or "December 4, 2026" in full. */
function formatDate(iso: string, style: "short" | "long"): string {
	const date = new Date(iso);
	if (style === "long") return date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
	const thisYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: thisYear ? undefined : "numeric" });
}

/* Notion's tag colours, defined in review.css. */
const TAG_COLORS = ["blue", "brown", "green", "pink", "yellow", "purple", "orange", "red"] as const;
type TagColor = (typeof TAG_COLORS)[number] | "gray";

/** A stable colour for a site's initial in the list. */
function colorFor(seed: string): TagColor {
	let hash = 0;
	for (const char of seed) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
	return TAG_COLORS[hash % TAG_COLORS.length] ?? "gray";
}

/** Each category keeps its colour, in the order the schema lists them. */
function categoryColor(category: string, categories: string[]): TagColor {
	const index = categories.indexOf(category);
	return index < 0 ? "gray" : (TAG_COLORS[index % TAG_COLORS.length] ?? "gray");
}

function initial(value: string): string {
	return ([...value.trim()][0] ?? "?").toUpperCase();
}

function displayHost(url: string): string {
	if (!isHttpUrl(url)) return url;
	const { hostname, pathname } = new URL(url);
	return `${hostname.replace(/^www\./, "")}${pathname.replace(/\/+$/, "")}`;
}

function mailto(email: string, subject: string, body: string): string {
	return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function replyEmail(outcome: Outcome, site: ReturnType<typeof siteFields>, title: string): string {
	const greeting = `Hi ${site.name || "there"},\n\n`;
	if (outcome.kind === "approved") {
		const listed = SHOWCASE_OPEN
			? "It's approved and is now listed at emdashcms.com/showcase."
			: "It's approved and will be listed at emdashcms.com/showcase when it opens.";
		return mailto(
			site.email,
			"Your site is in the EmDash showcase",
			`${greeting}Thanks for submitting ${title}. ${listed} Thanks for building with EmDash!\n`,
		);
	}
	return mailto(
		site.email,
		"Your EmDash showcase submission",
		`${greeting}Thanks for submitting ${title}. We can't list it right now because [reason]. If that changes, you're welcome to submit it again at emdashcms.com${SHOWCASE_SUBMIT_URL}.\n`,
	);
}

function isTyping(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
	);
}

/** The entry an approval created, which shouldn't count as a duplicate of itself. */
function approvedEntryId(outcome: Outcome | undefined): string | undefined {
	return outcome?.kind === "approved" ? outcome.entryId : undefined;
}

// --- Page ---

function ReviewPage() {
	const [submissions, setSubmissions] = React.useState<Submission[]>([]);
	const [entries, setEntries] = React.useState<ShowcaseEntry[]>([]);
	const [categories, setCategories] = React.useState<string[]>([]);
	const [media, setMedia] = React.useState<Record<string, MediaItem>>({});
	const [checks, setChecks] = React.useState<Record<string, CheckState>>({});
	const [edits, setEdits] = React.useState<Record<string, Edits>>({});
	const [outcomes, setOutcomes] = React.useState<Record<string, Outcome>>({});
	const [tab, setTab] = React.useState<"queue" | "done">("queue");
	const [selectedId, setSelectedId] = React.useState<string | null>(null);
	const [busy, setBusy] = React.useState<"approve" | "feature" | "reject" | "reopen" | null>(null);
	const [loading, setLoading] = React.useState(true);
	const [error, setError] = React.useState<string | null>(null);
	/* Media already requested, so re-renders don't fetch it again while the first request is in flight. */
	const requested = React.useRef(new Set<string>());

	const load = React.useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const { items: formItems } = await forms<{ items: { id: string; slug: string }[] }>("forms/list");
			const form = formItems.find((item) => item.slug === FORM_SLUG);
			if (!form) throw new Error(`There is no "${FORM_SLUG}" form yet.`);
			const all: Submission[] = [];
			let cursor: string | undefined;
			do {
				const page = await forms<{ items: Submission[]; cursor?: string }>("submissions/list", {
					formId: form.id,
					cursor,
					limit: 100,
				});
				all.push(...page.items);
				cursor = page.cursor ?? undefined;
			} while (cursor);
			/* Oldest first, so submissions are reviewed in the order they arrived. */
			all.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
			const [entryPage, fields] = await Promise.all([
				call<{ items: ShowcaseEntry[] }>(`content/${COLLECTION}?limit=100`),
				call<{ items: { slug: string; validation?: { options?: string[] } }[] }>(
					`schema/collections/${COLLECTION}/fields`,
				),
			]);
			setSubmissions(all);
			setEntries(entryPage.items ?? []);
			setCategories(fields.items.find((field) => field.slug === "category")?.validation?.options ?? []);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, []);

	React.useEffect(() => {
		void load();
	}, [load]);

	const queue = submissions.filter((submission) => submission.status !== "archived" || outcomes[submission.id]);
	const done = submissions.filter((submission) => submission.status === "archived");
	const shown = tab === "queue" ? queue : done;
	const selected = shown.find((submission) => submission.id === selectedId) ?? shown[0] ?? null;

	/* Loads the screenshots and checks the site for whichever submission is open. */
	React.useEffect(() => {
		if (!selected) return;
		for (const file of selected.files ?? []) {
			if (requested.current.has(file.mediaId)) continue;
			requested.current.add(file.mediaId);
			void call<{ item: MediaItem }>(`media/${encodeURIComponent(file.mediaId)}`).then(
				({ item }) => setMedia((current) => ({ ...current, [item.id]: item })),
				() => requested.current.delete(file.mediaId),
			);
		}
		const { url } = siteFields(selected);
		if (!checks[selected.id] && url) {
			setChecks((current) => ({ ...current, [selected.id]: "loading" }));
			call<SiteCheck>("plugins/showcase-review/check-site", { url }).then(
				(result) => setChecks((current) => ({ ...current, [selected.id]: result })),
				(cause: unknown) =>
					setChecks((current) => ({
						...current,
						[selected.id]: { failed: cause instanceof Error ? cause.message : String(cause) },
					})),
			);
		}
	}, [selected, checks]);

	const select = (offset: number) => {
		if (shown.length === 0) return;
		const index = selected ? shown.indexOf(selected) : -1;
		const next = shown[Math.min(shown.length - 1, Math.max(0, index + offset))];
		if (next) setSelectedId(next.id);
	};

	const nextInQueue = (afterId: string) => {
		const remaining = queue.filter((submission) => submission.id !== afterId && !outcomes[submission.id]);
		setSelectedId(remaining[0]?.id ?? afterId);
	};

	function draftFor(submission: Submission) {
		const site = siteFields(submission);
		const check = checks[submission.id];
		const suggestedUrl = check && typeof check === "object" && "reachable" in check ? check.suggestedUrl : null;
		const edit = edits[submission.id] ?? {};
		return {
			title: edit.title ?? site.title,
			url: edit.url ?? suggestedUrl ?? site.url,
			description: edit.description ?? site.description,
			category: edit.category ?? (categories.includes(site.category) ? site.category : ""),
		};
	}

	async function loadMedia(id: string): Promise<MediaItem> {
		return media[id] ?? (await call<{ item: MediaItem }>(`media/${encodeURIComponent(id)}`)).item;
	}

	function findDuplicate(url: string, ignoreId?: string) {
		const key = siteKey(url);
		return key ? (entries.find((entry) => entry.id !== ignoreId && siteKey(entry.data.url) === key) ?? null) : null;
	}

	function entryUsing(submission: Submission) {
		const ids = new Set((submission.files ?? []).map((file) => file.mediaId));
		return (
			entries.find((entry) => {
				const image = entry.data.screenshot;
				return (image?.id && ids.has(image.id)) || (image?.darkVariant?.id && ids.has(image.darkVariant.id));
			}) ?? null
		);
	}

	async function approve(submission: Submission, featured: boolean) {
		const draft = draftFor(submission);
		const title = draft.title.trim();
		const url = draft.url.trim();
		const description = draft.description.trim();
		if (!title) return setError("Add a site name before approving.");
		if (!isHttpUrl(url)) return setError("The site URL must start with http:// or https://.");
		if (description.length > DESCRIPTION_MAX) {
			return setError(`Shorten the description to ${DESCRIPTION_MAX} characters before approving.`);
		}
		const duplicate = findDuplicate(url);
		if (duplicate && !window.confirm(`The showcase already lists this site as "${duplicate.slug}". Add it again?`)) return;
		const light = fileFor(submission, "screenshot");
		if (!light) return setError("This submission has no screenshot, so it can't be approved here.");

		setBusy(featured ? "feature" : "approve");
		setError(null);
		try {
			const darkFile = fileFor(submission, "screenshot_dark");
			const [lightMedia, darkMedia] = await Promise.all([
				loadMedia(light.mediaId),
				darkFile ? loadMedia(darkFile.mediaId) : null,
			]);
			const screenshot = imageValue(lightMedia, `${title} homepage`);
			if (darkMedia) screenshot.darkVariant = imageValue(darkMedia, `${title} homepage in dark mode`);
			const data: Record<string, unknown> = { title, url, screenshot, featured };
			if (description) data.description = description;
			if (draft.category && categories.includes(draft.category)) data.category = draft.category;

			const slug = slugify(title) || slugify(new URL(url).hostname);
			let created: { id: string; slug: string };
			try {
				created = (await call<{ item: { id: string; slug: string } }>(`content/${COLLECTION}`, { data, slug, status: "draft" })).item;
			} catch (cause) {
				if (!(cause instanceof ApiError) || cause.code !== "SLUG_CONFLICT") throw cause;
				const unique = slugify(`${slug} ${new URL(url).hostname}`);
				created = (await call<{ item: { id: string; slug: string } }>(`content/${COLLECTION}`, { data, slug: unique, status: "draft" })).item;
			}
			try {
				await call(`content/${COLLECTION}/${encodeURIComponent(created.id)}/publish`, {});
			} catch (cause) {
				throw new Error(`Saved "${title}" as a draft but couldn't publish it: ${cause instanceof Error ? cause.message : cause}`);
			}
			const note = `Approved ${new Date().toISOString().slice(0, 10)} as showcase entry "${created.slug}" (${created.id}).`;
			await forms("submissions/update", {
				id: submission.id,
				status: "archived",
				notes: submission.notes ? `${submission.notes}\n${note}` : note,
			});
			setEntries((current) => [
				...current,
				{ id: created.id, slug: created.slug, status: "published", data: { url, screenshot } },
			]);
			setSubmissions((current) =>
				current.map((item) => (item.id === submission.id ? { ...item, status: "archived", notes: note } : item)),
			);
			setOutcomes((current) => ({
				...current,
				[submission.id]: { kind: "approved", entryId: created.id, slug: created.slug, featured },
			}));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	async function reject(submission: Submission) {
		const usedBy = entryUsing(submission);
		if (usedBy) {
			return setError(`Showcase entry "${usedBy.slug}" uses this submission's screenshot, so it can't be deleted.`);
		}
		const title = draftFor(submission).title || "this submission";
		if (!window.confirm(`Reject "${title}"? This deletes the submission and its screenshots.`)) return;
		setBusy("reject");
		setError(null);
		try {
			await forms("submissions/delete", { id: submission.id });
			setOutcomes((current) => ({ ...current, [submission.id]: { kind: "rejected" } }));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	async function reopen(submission: Submission) {
		setBusy("reopen");
		setError(null);
		try {
			await forms("submissions/update", { id: submission.id, status: "read" });
			setSubmissions((current) => current.map((item) => (item.id === submission.id ? { ...item, status: "read" } : item)));
			setTab("queue");
			setSelectedId(submission.id);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	/* J and K move through the list; A approves, F approves and features, R rejects. */
	React.useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target) || busy) return;
			const key = event.key.toLowerCase();
			if ((key === "j" || event.key === "ArrowDown") && selected && outcomes[selected.id]) nextInQueue(selected.id);
			else if (key === "j" || event.key === "ArrowDown") select(1);
			else if (key === "k" || event.key === "ArrowUp") select(-1);
			else if (tab === "queue" && selected && !outcomes[selected.id]) {
				if (key === "a") void approve(selected, false);
				else if (key === "f") void approve(selected, true);
				else if (key === "r") void reject(selected);
				else return;
			} else return;
			event.preventDefault();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const position = selected ? shown.indexOf(selected) : -1;
	const toReview = queue.filter((submission) => !outcomes[submission.id]).length;
	const remaining = selected
		? queue.filter((submission) => submission.id !== selected.id && !outcomes[submission.id]).length
		: 0;
	const views = [
		{ id: "queue", label: "To review", count: toReview, icon: "inbox" },
		{ id: "done", label: "Done", count: done.length, icon: "archive" },
	] as const;

	/* Keeps the open submission in view in the list as J and K move through it. */
	const listRef = React.useRef<HTMLUListElement>(null);
	React.useEffect(() => {
		listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
	}, [selected?.id]);

	return (
		<div className="sr-page">
			<header className="sr-head">
				<h1 className="sr-title">Showcase review</h1>
				<p className="sr-lede">
					Approve sites into the showcase or reject them. To have an agent help, ask it to{" "}
					<code className="sr-code">review showcase submissions</code>.
				</p>
			</header>

			{error && (
				<div className="sr-callout" data-tone="red" role="alert">
					<Icon name="alert" />
					<p className="sr-callout-body">{error}</p>
					<button type="button" className="sr-btn sr-btn--ghost sr-btn--sm" onClick={() => setError(null)}>
						Dismiss
					</button>
				</div>
			)}

			<div className="sr-split">
				<aside className="sr-pane" aria-label="Submissions">
					<div
						className="sr-views"
						role="tablist"
						aria-label="Submission views"
						onKeyDown={(event) => {
							if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
							event.preventDefault();
							const next = tab === "queue" ? "done" : "queue";
							setTab(next);
							event.currentTarget.querySelector<HTMLElement>(`[data-view="${next}"]`)?.focus();
						}}
					>
						{views.map((view) => (
							<button
								key={view.id}
								id={`sr-view-${view.id}`}
								data-view={view.id}
								type="button"
								role="tab"
								aria-selected={tab === view.id}
								aria-controls="sr-panel"
								tabIndex={tab === view.id ? 0 : -1}
								className="sr-view"
								onClick={() => setTab(view.id)}
							>
								<span className="sr-view-inner">
									<Icon name={view.icon} />
									{view.label}
									<span className="sr-view-count">{view.count}</span>
								</span>
							</button>
						))}
					</div>

					<div id="sr-panel" role="tabpanel" aria-labelledby={`sr-view-${tab}`} className="sr-pane-body">
						{loading ? (
							<ListSkeleton />
						) : shown.length === 0 ? (
							<p className="sr-pane-empty">{tab === "queue" ? "No submissions yet." : "Nothing here yet."}</p>
						) : (
							<ul ref={listRef} className="sr-list">
								{shown.map((submission) => {
									const site = siteFields(submission);
									const outcome = outcomes[submission.id];
									const label = site.title || displayHost(site.url) || "Untitled site";
									return (
										<li key={submission.id}>
											<button
												type="button"
												className="sr-row"
												aria-current={selected?.id === submission.id ? "true" : undefined}
												onClick={() => setSelectedId(submission.id)}
											>
												<span className="sr-avatar" data-color={colorFor(label)} aria-hidden="true">
													{initial(label)}
												</span>
												<span className="sr-row-text">
													<span className="sr-row-title">{site.title || "Untitled site"}</span>
													<span className="sr-row-meta">
														{displayHost(site.url) || "No URL"} · {formatDate(submission.createdAt, "short")}
													</span>
												</span>
												{outcome ? (
													<span className="sr-tag" data-color={outcome.kind === "approved" ? "green" : "gray"}>
														{outcome.kind === "approved" ? "Approved" : "Rejected"}
													</span>
												) : submission.status === "new" ? (
													<span className="sr-dot">
														<span className="sr-visually-hidden">New</span>
													</span>
												) : null}
											</button>
										</li>
									);
								})}
							</ul>
						)}
					</div>

					<p className="sr-keys">
						<kbd className="sr-kbd">J</kbd>
						<kbd className="sr-kbd">K</kbd>
						to move between submissions
					</p>
				</aside>

				<div className="sr-main">
					{loading ? (
						<DocSkeleton />
					) : selected ? (
						<Detail
							key={selected.id}
							submission={selected}
							media={media}
							check={checks[selected.id]}
							draft={draftFor(selected)}
							categories={categories}
							duplicate={findDuplicate(draftFor(selected).url, approvedEntryId(outcomes[selected.id]))}
							entry={entryUsing(selected)}
							outcome={outcomes[selected.id]}
							busy={busy}
							mode={tab}
							position={position}
							total={shown.length}
							remaining={remaining}
							onEdit={(change) =>
								setEdits((current) => ({ ...current, [selected.id]: { ...current[selected.id], ...change } }))
							}
							onApprove={(featured) => void approve(selected, featured)}
							onReject={() => void reject(selected)}
							onReopen={() => void reopen(selected)}
							onMove={select}
							onNext={() => nextInQueue(selected.id)}
						/>
					) : (
						<div className="sr-empty">
							<Icon name={tab === "queue" ? "inbox" : "archive"} />
							<p className="sr-empty-title">{tab === "queue" ? "Nothing to review" : "Nothing done yet"}</p>
							<p>
								{tab === "queue"
									? "New submissions from the showcase form appear here."
									: "Approved submissions stay here, with a link to their Showcase entry."}
							</p>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}

interface DetailProps {
	submission: Submission;
	media: Record<string, MediaItem>;
	check: CheckState | undefined;
	draft: { title: string; url: string; description: string; category: string };
	categories: string[];
	duplicate: ShowcaseEntry | null;
	entry: ShowcaseEntry | null;
	outcome: Outcome | undefined;
	busy: "approve" | "feature" | "reject" | "reopen" | null;
	mode: "queue" | "done";
	/** Where this submission sits in the list shown, from 0. */
	position: number;
	total: number;
	/** Submissions still to review besides this one. */
	remaining: number;
	onEdit: (change: Edits) => void;
	onApprove: (featured: boolean) => void;
	onReject: () => void;
	onReopen: () => void;
	onMove: (offset: number) => void;
	onNext: () => void;
}

function Detail(props: DetailProps) {
	const { submission, media, check, draft, categories, duplicate, entry, busy, mode } = props;
	/* The Done tab shows a submission's archive note, even one approved in this session. */
	const outcome = mode === "queue" ? props.outcome : undefined;
	const [dark, setDark] = React.useState(false);
	const ref = React.useRef<HTMLElement>(null);
	const urlId = React.useId();
	const categoryId = React.useId();
	const descriptionId = React.useId();
	const site = siteFields(submission);
	const lightFile = fileFor(submission, "screenshot");
	const darkFile = fileFor(submission, "screenshot_dark");
	const lightShot = lightFile ? media[lightFile.mediaId] : undefined;
	const darkShot = darkFile ? media[darkFile.mediaId] : undefined;
	const editable = mode === "queue" && !outcome;
	const descriptionLength = draft.description.trim().length;
	const name = draft.title || "the submitted site";

	/* A new submission opens at its top, even if the last one was scrolled down to its story. */
	React.useLayoutEffect(() => {
		const element = ref.current;
		if (element && element.getBoundingClientRect().top < 0) element.scrollIntoView({ block: "start" });
	}, []);

	return (
		<section ref={ref} className="sr-detail" aria-label={draft.title || "Submission"}>
			<div className="sr-bar">
				<div className="sr-bar-nav">
					<button
						type="button"
						className="sr-icon-btn"
						aria-label="Previous submission"
						aria-keyshortcuts="K"
						title="Previous (K)"
						disabled={props.position <= 0}
						onClick={() => props.onMove(-1)}
					>
						<Icon name="chevronUp" />
					</button>
					<button
						type="button"
						className="sr-icon-btn"
						aria-label="Next submission"
						aria-keyshortcuts="J"
						title="Next (J)"
						disabled={props.position >= props.total - 1}
						onClick={() => props.onMove(1)}
					>
						<Icon name="chevronDown" />
					</button>
					<span className="sr-position">
						{props.position + 1} of {props.total}
					</span>
				</div>

				<div className="sr-bar-actions">
					{editable ? (
						<>
							<button
								type="button"
								className="sr-btn sr-btn--danger"
								aria-keyshortcuts="R"
								disabled={busy !== null}
								onClick={props.onReject}
							>
								<Icon name="x" />
								{busy === "reject" ? "Rejecting…" : "Reject"}
								<Kbd>R</Kbd>
							</button>
							<span className="sr-bar-divider" aria-hidden="true" />
							<button
								type="button"
								className="sr-btn"
								aria-keyshortcuts="F"
								disabled={busy !== null}
								onClick={() => props.onApprove(true)}
							>
								<Icon name="star" />
								{busy === "feature" ? "Approving…" : "Approve and feature"}
								<Kbd>F</Kbd>
							</button>
							<button
								type="button"
								className="sr-btn sr-btn--primary"
								aria-keyshortcuts="A"
								disabled={busy !== null}
								onClick={() => props.onApprove(false)}
							>
								<Icon name="check" />
								{busy === "approve" ? "Approving…" : "Approve"}
								<Kbd>A</Kbd>
							</button>
						</>
					) : outcome ? (
						props.remaining > 0 ? (
							<button type="button" className="sr-btn sr-btn--primary" aria-keyshortcuts="J" onClick={props.onNext}>
								Next submission
								<Kbd>J</Kbd>
							</button>
						) : (
							<span className="sr-bar-note">All caught up</span>
						)
					) : mode === "done" ? (
						<button type="button" className="sr-btn" disabled={busy !== null} onClick={props.onReopen}>
							<Icon name="undo" />
							{busy === "reopen" ? "Moving…" : "Move back to review"}
						</button>
					) : null}
				</div>
			</div>

			<div className="sr-doc">
				<input
					className="sr-doc-title"
					aria-label="Site name"
					placeholder="Untitled site"
					value={draft.title}
					readOnly={!editable}
					onChange={(event) => props.onEdit({ title: event.target.value })}
				/>

				{outcome && <Result outcome={outcome} site={site} title={draft.title} />}
				{!outcome && mode === "done" && (
					<div className="sr-callout" data-tone="gray">
						<Icon name="archive" />
						<div className="sr-callout-body">
							<p>
								{entry ? (
									<>
										Listed in the showcase as{" "}
										<a className="sr-link" href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(entry.id)}`}>
											{entry.slug}
										</a>
										.
									</>
								) : (
									"Archived. No Showcase entry uses its screenshot."
								)}
							</p>
							{submission.notes && <p className="sr-callout-note">{submission.notes}</p>}
						</div>
					</div>
				)}

				<dl className="sr-props">
					<Prop icon="link" label="URL" htmlFor={urlId}>
						<div className="sr-prop-inline">
							<input
								id={urlId}
								className="sr-prop-input"
								type="url"
								placeholder="Empty"
								value={draft.url}
								readOnly={!editable}
								onChange={(event) => props.onEdit({ url: event.target.value })}
							/>
							{isHttpUrl(draft.url) && (
								<a
									className="sr-icon-btn"
									href={draft.url}
									target="_blank"
									rel="noreferrer noopener"
									aria-label={`Open ${displayHost(draft.url)} in a new tab`}
									title="Open the site"
								>
									<Icon name="external" />
								</a>
							)}
						</div>
						{draft.url !== site.url && site.url && <p className="sr-prop-hint">Submitted as {site.url}</p>}
					</Prop>

					<Prop icon="tag" label="Category" htmlFor={categoryId}>
						{editable ? (
							<span className="sr-select-wrap">
								<select
									id={categoryId}
									className="sr-select"
									data-color={draft.category ? categoryColor(draft.category, categories) : undefined}
									data-empty={draft.category ? undefined : ""}
									value={draft.category}
									onChange={(event) => props.onEdit({ category: event.target.value })}
								>
									<option value="">No category</option>
									{categories.map((category) => (
										<option key={category} value={category}>
											{category}
										</option>
									))}
								</select>
								<Icon name="chevronDown" />
							</span>
						) : draft.category ? (
							<ul className="sr-tags">
								<li className="sr-tag" data-color={categoryColor(draft.category, categories)}>
									{draft.category}
								</li>
							</ul>
						) : (
							<p className="sr-prop-text sr-muted">No category</p>
						)}
						{site.category && !categories.includes(site.category) && (
							<p className="sr-prop-hint">Submitted as {site.category}</p>
						)}
					</Prop>

					<Prop icon="text" label="Description" htmlFor={descriptionId}>
						<textarea
							id={descriptionId}
							className="sr-prop-input sr-prop-textarea"
							rows={2}
							placeholder="Empty"
							value={draft.description}
							readOnly={!editable}
							aria-describedby={`${descriptionId}-count`}
							onChange={(event) => props.onEdit({ description: event.target.value })}
						/>
						<p
							id={`${descriptionId}-count`}
							className="sr-prop-hint sr-counter"
							data-over={descriptionLength > DESCRIPTION_MAX ? "" : undefined}
						>
							{descriptionLength}/{DESCRIPTION_MAX} characters
						</p>
					</Prop>

					<Prop icon="checkCircle" label="Checks">
						<Checks check={check} duplicate={duplicate} mode={mode} />
					</Prop>

					<Prop icon="image" label="Screenshot">
						<ScreenshotFacts shot={lightShot} hasLight={Boolean(lightFile)} hasDark={Boolean(darkFile)} />
					</Prop>

					{site.migratedFrom && (
						<Prop icon="arrows" label="Moved from">
							<p className="sr-prop-text">{site.migratedFrom}</p>
						</Prop>
					)}

					<Prop icon="calendar" label="Submitted">
						<p className="sr-prop-text">{formatDate(submission.createdAt, "long")}</p>
					</Prop>

					<Prop icon="user" label="Submitted by">
						<p className="sr-prop-text">
							{site.name || "Unknown"}
							{site.email && (
								<>
									{" · "}
									<a className="sr-link" href={`mailto:${site.email}`}>
										{site.email}
									</a>
								</>
							)}
						</p>
					</Prop>
				</dl>

				<figure className="sr-figure">
					<div className="sr-shot" data-dark={dark && darkShot ? "" : undefined}>
						{lightShot && (
							<img
								className="sr-shot-img"
								data-variant="light"
								src={mediaSrc(lightShot)}
								alt={`Screenshot of ${name}`}
								aria-hidden={dark && darkShot ? true : undefined}
							/>
						)}
						{darkShot && (
							<img
								className="sr-shot-img"
								data-variant="dark"
								src={mediaSrc(darkShot)}
								alt={`Screenshot of ${name} in dark mode`}
								aria-hidden={dark ? undefined : true}
							/>
						)}
						{!lightShot && (
							<p className="sr-shot-empty">{lightFile ? "Loading screenshot…" : "No screenshot"}</p>
						)}
						{darkFile && (
							<div className="sr-segment" role="group" aria-label="Screenshot theme">
								<button type="button" aria-pressed={!dark} onClick={() => setDark(false)}>
									<Icon name="sun" />
									Light
								</button>
								<button type="button" aria-pressed={dark} onClick={() => setDark(true)}>
									<Icon name="moon" />
									Dark
								</button>
							</div>
						)}
					</div>
					<figcaption className="sr-caption">Cropped to 16:10, the way showcase cards show it.</figcaption>
				</figure>

				{site.story && (
					<section className="sr-section">
						<h3 className="sr-h3">What they built, and why EmDash</h3>
						<blockquote className="sr-quote">
							{site.story.split(/\n\s*\n/).map((paragraph, index) => (
								<p key={index}>{paragraph.trim()}</p>
							))}
						</blockquote>
					</section>
				)}
			</div>
		</section>
	);
}

function Prop(props: { icon: IconName; label: string; htmlFor?: string; children: React.ReactNode }) {
	const name = (
		<>
			<Icon name={props.icon} />
			{props.label}
		</>
	);
	return (
		<div className="sr-prop">
			<dt className="sr-prop-label">
				{props.htmlFor ? (
					<label className="sr-prop-name" htmlFor={props.htmlFor}>
						{name}
					</label>
				) : (
					<span className="sr-prop-name">{name}</span>
				)}
			</dt>
			<dd className="sr-prop-value">{props.children}</dd>
		</div>
	);
}

function Checks(props: { check: CheckState | undefined; duplicate: ShowcaseEntry | null; mode: "queue" | "done" }) {
	const { check, duplicate, mode } = props;
	const tags: { label: string; color: TagColor; title?: string }[] = [];
	const notes: string[] = [];

	if (check === undefined || check === "loading") {
		tags.push({ label: "Checking the site…", color: "gray" });
	} else if ("failed" in check) {
		tags.push({ label: "Couldn't check the site", color: "yellow" });
		notes.push(check.failed);
	} else if (!check.reachable) {
		tags.push({ label: "Not reachable", color: "red" });
		notes.push(check.error ?? `The site answered HTTP ${check.httpStatus}.`);
	} else {
		tags.push({ label: "Live", color: "green" });
		if (check.emdash === "yes") {
			tags.push({ label: "Runs EmDash", color: "green", title: check.evidence.join("\n") });
		} else if (check.emdash === "maybe") {
			tags.push({ label: "Might run EmDash", color: "yellow" });
			notes.push(`${check.evidence.join(". ")}.`);
		} else {
			tags.push({ label: "No sign of EmDash", color: "red" });
		}
	}
	if (mode === "queue") {
		if (duplicate) {
			tags.push({ label: "Already listed", color: "red" });
			notes.push(`The showcase lists this site as "${duplicate.slug}".`);
		} else {
			tags.push({ label: "Not listed yet", color: "green" });
		}
	}

	return (
		<>
			<ul className="sr-tags" aria-label="Checks">
				{tags.map((tag) => (
					<li key={tag.label} className="sr-tag" data-color={tag.color} title={tag.title}>
						{tag.label}
					</li>
				))}
			</ul>
			{notes.map((note) => (
				<p key={note} className="sr-prop-hint">
					{note}
				</p>
			))}
		</>
	);
}

function ScreenshotFacts(props: { shot: MediaItem | undefined; hasLight: boolean; hasDark: boolean }) {
	const { shot, hasLight, hasDark } = props;
	if (!hasLight) {
		return (
			<ul className="sr-tags">
				<li className="sr-tag" data-color="red">
					None
				</li>
			</ul>
		);
	}
	if (!shot) return <p className="sr-prop-text sr-muted">Loading…</p>;
	const sized = Boolean(shot.width && shot.height);
	const ratio = sized && Math.abs(shot.width! / shot.height! - 1.6) < 0.01;
	const big = sized && shot.width! >= SUGGESTED_WIDTH && shot.height! >= SUGGESTED_HEIGHT;
	return (
		<>
			<ul className="sr-tags">
				<li className="sr-tag" data-color={ratio && big ? "green" : "yellow"}>
					{sized ? `${shot.width} × ${shot.height}` : "Size unknown"}
				</li>
				<li className="sr-tag" data-color="gray">
					{hasDark ? "Light and dark" : "Light only"}
				</li>
			</ul>
			{!(ratio && big) && (
				<p className="sr-prop-hint">
					Cards use 16:10 at {SUGGESTED_WIDTH} × {SUGGESTED_HEIGHT} or larger.
				</p>
			)}
		</>
	);
}

function Result(props: { outcome: Outcome; site: ReturnType<typeof siteFields>; title: string }) {
	const { outcome, site, title } = props;
	const approved = outcome.kind === "approved";
	return (
		<div className="sr-callout" data-tone={approved ? "green" : "gray"} role="status">
			<Icon name={approved ? "checkCircle" : "trash"} />
			<div className="sr-callout-body">
				<p className="sr-callout-title">
					{approved
						? `Approved${outcome.featured ? " and featured" : ""}.`
						: "Rejected. The submission and its screenshots are deleted."}
				</p>
				{approved && !SHOWCASE_OPEN && <p>It's published, and /showcase lists it once the showcase opens.</p>}
				<div className="sr-callout-actions">
					{approved && (
						<a
							className="sr-btn sr-btn--sm"
							href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(outcome.entryId)}`}
						>
							<Icon name="file" />
							Open the entry
						</a>
					)}
					{site.email && (
						<a className="sr-btn sr-btn--sm" href={replyEmail(outcome, site, title || site.title)}>
							<Icon name="mail" />
							Email {site.name || site.email}
						</a>
					)}
				</div>
			</div>
		</div>
	);
}

function ListSkeleton() {
	return (
		<div role="status">
			<span className="sr-visually-hidden">Loading submissions…</span>
			<ul className="sr-list" aria-hidden="true">
				{["68%", "52%", "60%"].map((width) => (
					<li key={width} className="sr-row sr-row--skeleton">
						<span className="sr-skel sr-skel--avatar" />
						<span className="sr-row-text">
							<span className="sr-skel" style={{ width }} />
							<span className="sr-skel sr-skel--sm" />
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

function DocSkeleton() {
	return (
		<div className="sr-doc" aria-hidden="true">
			<span className="sr-skel sr-skel--title" />
			<div className="sr-props">
				{["58%", "22%", "74%", "40%", "30%"].map((width) => (
					<div key={width} className="sr-prop sr-prop--skeleton">
						<span className="sr-skel" style={{ width: "5rem" }} />
						<span className="sr-skel" style={{ width }} />
					</div>
				))}
			</div>
			<span className="sr-skel sr-skel--shot" />
		</div>
	);
}

function Kbd(props: { children: string }) {
	return (
		<kbd className="sr-kbd" aria-hidden="true">
			{props.children}
		</kbd>
	);
}

// --- Icons (24px grid, drawn at a 1.5px stroke whatever their size) ---

const ICONS = {
	alert: (
		<>
			<circle cx="12" cy="12" r="10" />
			<path d="M12 8v4" />
			<path d="M12 16h.01" />
		</>
	),
	archive: (
		<>
			<rect width="20" height="5" x="2" y="3" rx="1" />
			<path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
			<path d="M10 12h4" />
		</>
	),
	arrows: (
		<>
			<path d="m16 3 4 4-4 4" />
			<path d="M20 7H4" />
			<path d="m8 21-4-4 4-4" />
			<path d="M4 17h16" />
		</>
	),
	calendar: (
		<>
			<path d="M8 2v4" />
			<path d="M16 2v4" />
			<rect width="18" height="18" x="3" y="4" rx="2" />
			<path d="M3 10h18" />
		</>
	),
	check: <path d="M20 6 9 17l-5-5" />,
	checkCircle: (
		<>
			<circle cx="12" cy="12" r="10" />
			<path d="m9 12 2 2 4-4" />
		</>
	),
	chevronDown: <path d="m6 9 6 6 6-6" />,
	chevronUp: <path d="m18 15-6-6-6 6" />,
	external: (
		<>
			<path d="M7 7h10v10" />
			<path d="M7 17 17 7" />
		</>
	),
	file: (
		<>
			<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
			<path d="M14 2v4a2 2 0 0 0 2 2h4" />
			<path d="M16 13H8" />
			<path d="M16 17H8" />
		</>
	),
	image: (
		<>
			<rect width="18" height="18" x="3" y="3" rx="2" />
			<circle cx="9" cy="9" r="2" />
			<path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
		</>
	),
	inbox: (
		<>
			<path d="M22 12h-6l-2 3h-4l-2-3H2" />
			<path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
		</>
	),
	link: (
		<>
			<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
			<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
		</>
	),
	mail: (
		<>
			<rect width="20" height="16" x="2" y="4" rx="2" />
			<path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
		</>
	),
	moon: <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />,
	star: (
		<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z" />
	),
	sun: (
		<>
			<circle cx="12" cy="12" r="4" />
			<path d="M12 2v2" />
			<path d="M12 20v2" />
			<path d="m4.93 4.93 1.41 1.41" />
			<path d="m17.66 17.66 1.41 1.41" />
			<path d="M2 12h2" />
			<path d="M20 12h2" />
			<path d="m6.34 17.66-1.41 1.41" />
			<path d="m19.07 4.93-1.41 1.41" />
		</>
	),
	tag: (
		<>
			<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
			<circle cx="7.5" cy="7.5" r=".5" />
		</>
	),
	text: (
		<>
			<path d="M21 6H3" />
			<path d="M15 12H3" />
			<path d="M17 18H3" />
		</>
	),
	trash: (
		<>
			<path d="M3 6h18" />
			<path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
			<path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
		</>
	),
	undo: (
		<>
			<path d="M9 14 4 9l5-5" />
			<path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11" />
		</>
	),
	user: (
		<>
			<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
			<circle cx="12" cy="7" r="4" />
		</>
	),
	x: (
		<>
			<path d="M18 6 6 18" />
			<path d="m6 6 12 12" />
		</>
	),
} satisfies Record<string, React.ReactNode>;

type IconName = keyof typeof ICONS;

function Icon(props: { name: IconName }) {
	return (
		<svg
			className="sr-icon"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.5}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
		>
			{ICONS[props.name]}
		</svg>
	);
}

export const pages: PluginAdminExports["pages"] = {
	"/": ReviewPage,
};
