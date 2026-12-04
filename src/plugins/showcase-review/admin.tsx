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

function formatDate(iso: string): string {
	return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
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

	return (
		<div className="sr-page">
			<header className="sr-head">
				<div>
					<h1 className="sr-title">Showcase review</h1>
					<p className="sr-lede">
						Approve sites into the showcase or reject them. You can also ask an agent to "review showcase
						submissions".
					</p>
				</div>
				<div className="sr-tabs" role="tablist" aria-label="Submissions">
					<button
						type="button"
						role="tab"
						aria-selected={tab === "queue"}
						className="sr-tab"
						onClick={() => setTab("queue")}
					>
						To review <span className="sr-count">{queue.filter((s) => !outcomes[s.id]).length}</span>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={tab === "done"}
						className="sr-tab"
						onClick={() => setTab("done")}
					>
						Done <span className="sr-count">{done.length}</span>
					</button>
				</div>
			</header>

			{error && (
				<div className="sr-banner sr-banner--danger" role="alert">
					<span>{error}</span>
					<button type="button" className="sr-link" onClick={() => setError(null)}>
						Dismiss
					</button>
				</div>
			)}

			{loading ? (
				<p className="sr-empty">Loading submissions…</p>
			) : shown.length === 0 ? (
				<div className="sr-empty">
					<p className="sr-empty-title">{tab === "queue" ? "Nothing to review" : "Nothing done yet"}</p>
					<p>
						{tab === "queue"
							? "New submissions from the showcase form appear here."
							: "Approved submissions stay here, with a link to their Showcase entry."}
					</p>
				</div>
			) : (
				<div className="sr-body">
					<ul className="sr-list" aria-label={tab === "queue" ? "Submissions to review" : "Done submissions"}>
						{shown.map((submission) => {
							const site = siteFields(submission);
							const outcome = outcomes[submission.id];
							return (
								<li key={submission.id}>
									<button
										type="button"
										className="sr-item"
										aria-current={selected?.id === submission.id ? "true" : undefined}
										onClick={() => setSelectedId(submission.id)}
									>
										<span className="sr-item-title">{site.title || "Untitled site"}</span>
										<span className="sr-item-meta">
											{displayHost(site.url)} · {formatDate(submission.createdAt)}
										</span>
										{outcome && (
											<span className={`sr-pill sr-pill--${outcome.kind === "approved" ? "ok" : "muted"}`}>
												{outcome.kind === "approved" ? "Approved" : "Rejected"}
											</span>
										)}
										{!outcome && submission.status === "new" && <span className="sr-dot" aria-label="New" />}
									</button>
								</li>
							);
						})}
					</ul>

					{selected && (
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
							onEdit={(change) =>
								setEdits((current) => ({ ...current, [selected.id]: { ...current[selected.id], ...change } }))
							}
							onApprove={(featured) => void approve(selected, featured)}
							onReject={() => void reject(selected)}
							onReopen={() => void reopen(selected)}
							onNext={() => nextInQueue(selected.id)}
						/>
					)}
				</div>
			)}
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
	onEdit: (change: Edits) => void;
	onApprove: (featured: boolean) => void;
	onReject: () => void;
	onReopen: () => void;
	onNext: () => void;
}

function Detail(props: DetailProps) {
	const { submission, media, check, draft, categories, duplicate, entry, outcome, busy, mode } = props;
	const [dark, setDark] = React.useState(false);
	const site = siteFields(submission);
	const lightFile = fileFor(submission, "screenshot");
	const darkFile = fileFor(submission, "screenshot_dark");
	const shownFile = dark && darkFile ? darkFile : lightFile;
	const shot = shownFile ? media[shownFile.mediaId] : undefined;
	const lightShot = lightFile ? media[lightFile.mediaId] : undefined;
	const readOnly = mode === "done" || Boolean(outcome);
	const descriptionLength = draft.description.trim().length;

	return (
		<section className="sr-detail" aria-label={site.title || "Submission"}>
			<div className="sr-shot">
				{shot ? (
					<img src={mediaSrc(shot)} alt={`Screenshot of ${site.title || "the submitted site"}`} />
				) : (
					<div className="sr-shot-empty">{shownFile ? "Loading screenshot…" : "No screenshot"}</div>
				)}
				{darkFile && (
					<div className="sr-segment" role="group" aria-label="Screenshot theme">
						<button type="button" aria-pressed={!dark} onClick={() => setDark(false)}>
							Light
						</button>
						<button type="button" aria-pressed={dark} onClick={() => setDark(true)}>
							Dark
						</button>
					</div>
				)}
			</div>

			<div className="sr-summary">
				<h2 className="sr-site">{draft.title || "Untitled site"}</h2>
				{isHttpUrl(draft.url) && (
					<a className="sr-link" href={draft.url} target="_blank" rel="noreferrer noopener">
						{displayHost(draft.url)} ↗
					</a>
				)}
				<p className="sr-meta">
					{[site.category || "No category", site.migratedFrom && `Moved from ${site.migratedFrom}`, `Submitted ${formatDate(submission.createdAt)}`]
						.filter(Boolean)
						.join(" · ")}
				</p>
			</div>

			<Checks check={check} duplicate={duplicate} shot={lightShot} hasScreenshot={Boolean(lightFile)} mode={mode} />

			{outcome ? (
				<Result outcome={outcome} site={site} title={draft.title} onNext={props.onNext} />
			) : mode === "done" ? (
				<div className="sr-result">
					<p>
						{entry ? (
							<>
								Listed as{" "}
								<a className="sr-link" href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(entry.id)}`}>
									{entry.slug}
								</a>
								.
							</>
						) : (
							"Archived. No Showcase entry uses its screenshot."
						)}
					</p>
					{submission.notes && <p className="sr-note">{submission.notes}</p>}
					<div className="sr-actions">
						<button type="button" className="sr-button" disabled={busy !== null} onClick={props.onReopen}>
							Move back to review
						</button>
					</div>
				</div>
			) : null}

			<div className="sr-fields">
				<label className="sr-field">
					<span className="sr-label">Site name</span>
					<input
						className="sr-input"
						value={draft.title}
						readOnly={readOnly}
						onChange={(event) => props.onEdit({ title: event.target.value })}
					/>
				</label>
				<label className="sr-field">
					<span className="sr-label">Site URL</span>
					<input
						className="sr-input"
						type="url"
						value={draft.url}
						readOnly={readOnly}
						onChange={(event) => props.onEdit({ url: event.target.value })}
					/>
					{draft.url !== site.url && site.url && <span className="sr-hint">Submitted as {site.url}</span>}
				</label>
				<label className="sr-field sr-field--wide">
					<span className="sr-label">
						Description
						<span className={descriptionLength > DESCRIPTION_MAX ? "sr-counter sr-counter--over" : "sr-counter"}>
							{descriptionLength}/{DESCRIPTION_MAX}
						</span>
					</span>
					<textarea
						className="sr-input sr-textarea"
						rows={3}
						value={draft.description}
						readOnly={readOnly}
						onChange={(event) => props.onEdit({ description: event.target.value })}
					/>
				</label>
				<label className="sr-field">
					<span className="sr-label">Category</span>
					<select
						className="sr-input"
						value={draft.category}
						disabled={readOnly}
						onChange={(event) => props.onEdit({ category: event.target.value })}
					>
						<option value="">None</option>
						{categories.map((category) => (
							<option key={category} value={category}>
								{category}
							</option>
						))}
					</select>
					{site.category && !categories.includes(site.category) && (
						<span className="sr-hint">Submitted as {site.category}</span>
					)}
				</label>
			</div>

			{(site.story || site.name || site.email) && (
				<dl className="sr-facts">
					{site.story && (
						<div className="sr-fact sr-fact--wide">
							<dt>What they built, and why EmDash</dt>
							<dd className="sr-story">{site.story}</dd>
						</div>
					)}
					<div className="sr-fact">
						<dt>Submitted by</dt>
						<dd>
							{site.name || "Unknown"}
							{site.email && (
								<>
									{" · "}
									<a className="sr-link" href={`mailto:${site.email}`}>
										{site.email}
									</a>
								</>
							)}
						</dd>
					</div>
				</dl>
			)}

			{mode === "queue" && !outcome && (
				<div className="sr-actions sr-actions--sticky">
					<button
						type="button"
						className="sr-button sr-button--primary"
						disabled={busy !== null}
						onClick={() => props.onApprove(false)}
					>
						{busy === "approve" ? "Approving…" : "Approve"} <kbd>A</kbd>
					</button>
					<button type="button" className="sr-button" disabled={busy !== null} onClick={() => props.onApprove(true)}>
						{busy === "feature" ? "Approving…" : "Approve and feature"} <kbd>F</kbd>
					</button>
					<span className="sr-spacer" />
					<button
						type="button"
						className="sr-button sr-button--danger"
						disabled={busy !== null}
						onClick={props.onReject}
					>
						{busy === "reject" ? "Rejecting…" : "Reject"} <kbd>R</kbd>
					</button>
				</div>
			)}
			{mode === "queue" && !outcome && (
				<p className="sr-keys">
					<kbd>J</kbd> <kbd>K</kbd> move between submissions
				</p>
			)}
		</section>
	);
}

function Checks(props: {
	check: CheckState | undefined;
	duplicate: ShowcaseEntry | null;
	shot: MediaItem | undefined;
	hasScreenshot: boolean;
	mode: "queue" | "done";
}) {
	const { check, duplicate, shot, hasScreenshot, mode } = props;
	const items: { label: string; tone: "ok" | "warn" | "bad" | "muted"; detail?: string }[] = [];

	if (check === undefined || check === "loading") {
		items.push({ label: "Checking the site…", tone: "muted" });
	} else if ("failed" in check) {
		items.push({ label: "Couldn't check the site", tone: "warn", detail: check.failed });
	} else {
		items.push(
			check.reachable
				? { label: "Live", tone: "ok" }
				: { label: "Not reachable", tone: "bad", detail: check.error ?? `HTTP ${check.httpStatus}` },
		);
		if (check.reachable) {
			items.push(
				check.emdash === "yes"
					? { label: "Runs EmDash", tone: "ok", detail: check.evidence.join("\n") }
					: check.emdash === "maybe"
						? { label: "Might run EmDash", tone: "warn", detail: check.evidence.join("\n") }
						: { label: "No sign of EmDash", tone: "bad" },
			);
		}
	}
	if (mode === "queue") {
		items.push(
			duplicate
				? { label: `Already listed as ${duplicate.slug}`, tone: "bad" }
				: { label: "Not listed yet", tone: "ok" },
		);
	}
	if (!hasScreenshot) items.push({ label: "No screenshot", tone: "bad" });
	else if (shot?.width && shot.height) {
		const ratio = Math.abs(shot.width / shot.height - 1.6) < 0.01;
		const big = shot.width >= SUGGESTED_WIDTH && shot.height >= SUGGESTED_HEIGHT;
		items.push({
			label: `Screenshot ${shot.width} × ${shot.height}`,
			tone: ratio && big ? "ok" : "warn",
			detail: ratio && big ? undefined : `Cards use 16:10 at ${SUGGESTED_WIDTH} × ${SUGGESTED_HEIGHT} or larger.`,
		});
	}

	return (
		<ul className="sr-checks" aria-label="Checks">
			{items.map((item) => (
				<li key={item.label} className={`sr-pill sr-pill--${item.tone}`} title={item.detail}>
					<span aria-hidden="true">{item.tone === "ok" ? "✓" : item.tone === "muted" ? "…" : "!"}</span>
					{item.label}
				</li>
			))}
		</ul>
	);
}

function Result(props: { outcome: Outcome; site: ReturnType<typeof siteFields>; title: string; onNext: () => void }) {
	const { outcome, site, title } = props;
	return (
		<div className={`sr-result sr-result--${outcome.kind}`} role="status">
			<p className="sr-result-title">
				{outcome.kind === "approved"
					? `Approved${outcome.featured ? " and featured" : ""}.`
					: "Rejected. The submission and its screenshots are deleted."}
			</p>
			{outcome.kind === "approved" && !SHOWCASE_OPEN && (
				<p>It's published, and /showcase lists it once the showcase opens.</p>
			)}
			<div className="sr-actions">
				{outcome.kind === "approved" && (
					<a className="sr-button" href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(outcome.entryId)}`}>
						Open in Showcase
					</a>
				)}
				{site.email && (
					<a className="sr-button" href={replyEmail(outcome, site, title || site.title)}>
						Email {site.name || site.email}
					</a>
				)}
				<button type="button" className="sr-button sr-button--primary" onClick={props.onNext}>
					Next submission <kbd>J</kbd>
				</button>
			</div>
		</div>
	);
}

export const pages: PluginAdminExports["pages"] = {
	"/": ReviewPage,
};
