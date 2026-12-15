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

import {
	Badge,
	Banner,
	Button,
	Dialog,
	Empty,
	Input,
	InputArea,
	LayerCard,
	Link,
	LinkButton,
	Loader,
	Select,
	SkeletonLine,
	Tabs,
	Text,
	Tooltip,
} from "@cloudflare/kumo";
import {
	ArchiveIcon,
	ArrowCounterClockwiseIcon,
	ArrowRightIcon,
	CaretDownIcon,
	CaretUpIcon,
	CheckIcon,
	CheckCircleIcon,
	EnvelopeSimpleIcon,
	FileTextIcon,
	MoonIcon,
	StarIcon,
	SunIcon,
	TrashIcon,
	TrayIcon,
	WarningIcon,
	WarningCircleIcon,
	XIcon,
} from "@phosphor-icons/react";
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

/** A decision waiting on the confirmation dialog. */
type Confirmation =
	| { kind: "reject"; submission: Submission; title: string }
	| { kind: "duplicate"; submission: Submission; featured: boolean; slug: string; draft: boolean };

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

/** Every Showcase entry, drafts included. The content API returns at most 100 a page. */
async function loadEntries(): Promise<ShowcaseEntry[]> {
	const all: ShowcaseEntry[] = [];
	let cursor: string | undefined;
	do {
		const query = new URLSearchParams({ limit: "100" });
		if (cursor) query.set("cursor", cursor);
		const page = await call<{ items?: ShowcaseEntry[]; nextCursor?: string }>(`content/${COLLECTION}?${query}`);
		all.push(...(page.items ?? []));
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return all;
}

/** The entry that shows a submission's screenshot. Deleting the submission would delete that screenshot. */
function entryUsing(submission: Submission, entries: ShowcaseEntry[]): ShowcaseEntry | null {
	const ids = new Set((submission.files ?? []).map((file) => file.mediaId));
	return (
		entries.find((entry) => {
			const image = entry.data.screenshot;
			return (image?.id && ids.has(image.id)) || (image?.darkVariant?.id && ids.has(image.darkVariant.id));
		}) ?? null
	);
}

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
	/* Media that couldn't be loaded, so its screenshot shows an error instead of loading forever. */
	const [mediaFailed, setMediaFailed] = React.useState<Record<string, true>>({});
	const [checks, setChecks] = React.useState<Record<string, CheckState>>({});
	const [edits, setEdits] = React.useState<Record<string, Edits>>({});
	const [outcomes, setOutcomes] = React.useState<Record<string, Outcome>>({});
	const [tab, setTab] = React.useState<"queue" | "done">("queue");
	const [selectedId, setSelectedId] = React.useState<string | null>(null);
	const [busy, setBusy] = React.useState<"approve" | "feature" | "reject" | "reopen" | null>(null);
	const [loading, setLoading] = React.useState(true);
	const [error, setError] = React.useState<string | null>(null);
	/* The dialog keeps its last confirmation while it animates closed. */
	const [confirmation, setConfirmation] = React.useState<Confirmation | null>(null);
	const [dialogOpen, setDialogOpen] = React.useState(false);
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
			const [allEntries, fields] = await Promise.all([
				loadEntries(),
				call<{ items: { slug: string; validation?: { options?: string[] } }[] }>(
					`schema/collections/${COLLECTION}/fields`,
				),
			]);
			setSubmissions(all);
			setEntries(allEntries);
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
				() => setMediaFailed((current) => ({ ...current, [file.mediaId]: true })),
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

	function ask(next: Confirmation) {
		setConfirmation(next);
		setDialogOpen(true);
	}

	async function approve(submission: Submission, featured: boolean, confirmed = false) {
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
		if (duplicate && !confirmed) {
			return ask({ kind: "duplicate", submission, featured, slug: duplicate.slug, draft: duplicate.status === "draft" });
		}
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
			/* Tracked from the moment it exists, so a retry after a later failure meets the duplicate check. */
			setEntries((current) => [
				...current,
				{ id: created.id, slug: created.slug, status: "draft", data: { url, screenshot } },
			]);
			try {
				await call(`content/${COLLECTION}/${encodeURIComponent(created.id)}/publish`, {});
			} catch (cause) {
				throw new Error(`Saved "${title}" as a draft but couldn't publish it: ${cause instanceof Error ? cause.message : cause}`);
			}
			setEntries((current) => current.map((entry) => (entry.id === created.id ? { ...entry, status: "published" } : entry)));
			/* The entry is live from here on, whether or not the submission archives. */
			setOutcomes((current) => ({
				...current,
				[submission.id]: { kind: "approved", entryId: created.id, slug: created.slug, featured },
			}));
			const note = `Approved ${new Date().toISOString().slice(0, 10)} as showcase entry "${created.slug}" (${created.id}).`;
			const notes = submission.notes ? `${submission.notes}\n${note}` : note;
			try {
				await forms("submissions/update", { id: submission.id, status: "archived", notes });
			} catch (cause) {
				throw new Error(
					`Published "${created.slug}" but couldn't archive the submission, so archive it in Forms → Submissions: ${cause instanceof Error ? cause.message : cause}`,
				);
			}
			setSubmissions((current) =>
				current.map((item) => (item.id === submission.id ? { ...item, status: "archived", notes } : item)),
			);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	async function reject(submission: Submission, confirmed = false) {
		const usedBy = entryUsing(submission, entries);
		if (usedBy) {
			return setError(`Showcase entry "${usedBy.slug}" uses this submission's screenshot, so it can't be deleted.`);
		}
		if (!confirmed) return ask({ kind: "reject", submission, title: draftFor(submission).title || "this submission" });
		setBusy("reject");
		setError(null);
		try {
			/* Deleting can't be undone. The agent or another reviewer may have approved it since this page loaded. */
			const [latest, latestEntries] = await Promise.all([
				forms<Submission>("submissions/get", { id: submission.id }),
				loadEntries(),
			]);
			setEntries(latestEntries);
			const usedNow = entryUsing(submission, latestEntries);
			if (usedNow) {
				throw new Error(`Showcase entry "${usedNow.slug}" now uses this submission's screenshot, so it can't be deleted.`);
			}
			if (latest.status === "archived") {
				throw new Error("This submission was archived since the page loaded. Reload the page to see where it went.");
			}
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
			/* An approval from this session no longer applies, so the queue shows its actions again. */
			setOutcomes((current) => {
				const { [submission.id]: _, ...rest } = current;
				return rest;
			});
			setTab("queue");
			setSelectedId(submission.id);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(null);
		}
	}

	const position = selected ? shown.indexOf(selected) : -1;
	const toReview = queue.filter((submission) => !outcomes[submission.id]).length;
	const remaining = selected
		? queue.filter((submission) => submission.id !== selected.id && !outcomes[submission.id]).length
		: 0;

	/* Keeps the open submission in view in the list. */
	const listRef = React.useRef<HTMLUListElement>(null);
	React.useEffect(() => {
		listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
	}, [selected?.id]);

	function confirmAction() {
		setDialogOpen(false);
		if (!confirmation) return;
		if (confirmation.kind === "reject") void reject(confirmation.submission, true);
		else void approve(confirmation.submission, confirmation.featured, true);
	}

	return (
		<div className="sr-page">
			<header className="sr-head">
				<Text as="h1" variant="heading1">
					Showcase review
				</Text>
				<Text variant="secondary">
					Approve sites into the showcase or reject them. To have an agent help, ask it to{" "}
					<span className="sr-mono">review showcase submissions</span>.
				</Text>
			</header>

			{error && (
				<Banner
					variant="error"
					icon={<WarningCircleIcon weight="fill" />}
					title={error}
					action={<Banner.Action variant="ghost" icon={<XIcon />} aria-label="Dismiss" onClick={() => setError(null)} />}
				/>
			)}

			<div className="sr-split">
				<aside className="sr-pane" aria-label="Submissions">
					<Tabs
						variant="segmented"
						value={tab}
						onValueChange={(value) => setTab(value === "done" ? "done" : "queue")}
						tabs={[
							{ value: "queue", label: <TabLabel label="To review" count={toReview} /> },
							{ value: "done", label: <TabLabel label="Done" count={done.length} /> },
						]}
					/>
					{loading ? (
						<div className="sr-skeleton" role="status" aria-label="Loading submissions">
							<SkeletonLine />
							<SkeletonLine />
							<SkeletonLine />
						</div>
					) : shown.length === 0 ? (
						<Text variant="secondary">{tab === "queue" ? "No submissions yet." : "Nothing here yet."}</Text>
					) : (
						<ul ref={listRef} className="sr-list">
							{shown.map((submission) => {
								const site = siteFields(submission);
								const outcome = tab === "queue" ? outcomes[submission.id] : undefined;
								return (
									<li key={submission.id}>
										<button
											type="button"
											className="sr-row"
											aria-current={selected?.id === submission.id ? "true" : undefined}
											onClick={() => setSelectedId(submission.id)}
										>
											<span className="sr-row-text">
												<span className="sr-row-title">{site.title || "Untitled site"}</span>
												<span className="sr-row-meta">
													{displayHost(site.url) || "No URL"} · {formatDate(submission.createdAt, "short")}
												</span>
											</span>
											{outcome ? (
												<Badge variant={outcome.kind === "approved" ? "success" : "neutral"}>
													{outcome.kind === "approved" ? "Approved" : "Rejected"}
												</Badge>
											) : submission.status === "new" ? (
												<Badge variant="info">New</Badge>
											) : null}
										</button>
									</li>
								);
							})}
						</ul>
					)}
				</aside>

				<div className="sr-main">
					{loading ? (
						<div className="sr-loading">
							<Loader size={24} aria-label="Loading" />
						</div>
					) : selected ? (
						<Detail
							key={selected.id}
							submission={selected}
							media={media}
							mediaFailed={mediaFailed}
							check={checks[selected.id]}
							draft={draftFor(selected)}
							categories={categories}
							duplicate={findDuplicate(draftFor(selected).url, approvedEntryId(outcomes[selected.id]))}
							entry={entryUsing(selected, entries)}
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
						<Empty
							icon={tab === "queue" ? <TrayIcon size={32} /> : <ArchiveIcon size={32} />}
							title={tab === "queue" ? "Nothing to review" : "Nothing done yet"}
							description={
								tab === "queue"
									? "New submissions from the showcase form appear here."
									: "Approved submissions stay here, with a link to their Showcase entry."
							}
						/>
					)}
				</div>
			</div>

			{/* Always rendered, so the dialog animates open and closed. */}
			<Dialog.Root role="alertdialog" open={dialogOpen} onOpenChange={setDialogOpen}>
				<Dialog size="sm" className="sr-dialog">
					<Dialog.Title className="sr-dialog-title">
						{confirmation?.kind === "duplicate" ? "Add this site again?" : `Reject ${confirmation?.title ?? "this submission"}?`}
					</Dialog.Title>
					<Dialog.Description className="sr-dialog-description">
						{confirmation?.kind === "duplicate"
							? confirmation.draft
								? `There's already an unpublished draft for this site, "${confirmation.slug}". Publish or delete it in Showcase instead.`
								: `The showcase already lists this site as "${confirmation.slug}".`
							: "This deletes the submission and its screenshots."}
					</Dialog.Description>
					<div className="sr-dialog-actions">
						<Dialog.Close
							render={(closeProps) => (
								<Button {...closeProps} variant="secondary">
									Cancel
								</Button>
							)}
						/>
						<Button variant={confirmation?.kind === "duplicate" ? "primary" : "destructive"} onClick={confirmAction}>
							{confirmation?.kind === "duplicate" ? "Add it again" : "Reject"}
						</Button>
					</div>
				</Dialog>
			</Dialog.Root>
		</div>
	);
}

function TabLabel(props: { label: string; count: number }) {
	return (
		<span className="sr-tab">
			{props.label}
			<span className="sr-tab-count">{props.count}</span>
		</span>
	);
}

interface DetailProps {
	submission: Submission;
	media: Record<string, MediaItem>;
	mediaFailed: Record<string, true>;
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
	const { submission, media, mediaFailed, check, draft, categories, duplicate, entry, busy, mode } = props;
	/* The Done tab shows a submission's archive note, even one approved in this session. */
	const outcome = mode === "queue" ? props.outcome : undefined;
	const [dark, setDark] = React.useState(false);
	const ref = React.useRef<HTMLElement>(null);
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
					<Tooltip
						content="Previous submission"
						render={
							<Button
								variant="ghost"
								shape="square"
								size="sm"
								icon={<CaretUpIcon />}
								aria-label="Previous submission"
								disabled={props.position <= 0}
								onClick={() => props.onMove(-1)}
							/>
						}
					/>
					<Tooltip
						content="Next submission"
						render={
							<Button
								variant="ghost"
								shape="square"
								size="sm"
								icon={<CaretDownIcon />}
								aria-label="Next submission"
								disabled={props.position >= props.total - 1}
								onClick={() => props.onMove(1)}
							/>
						}
					/>
					<span className="sr-position">
						{props.position + 1} of {props.total}
					</span>
				</div>

				<div className="sr-bar-actions">
					{editable ? (
						<>
							<Button
								variant="secondary-destructive"
								icon={<XIcon />}
								loading={busy === "reject"}
								disabled={busy !== null}
								onClick={props.onReject}
							>
								Reject
							</Button>
							<Button
								variant="secondary"
								icon={<StarIcon />}
								loading={busy === "feature"}
								disabled={busy !== null}
								onClick={() => props.onApprove(true)}
							>
								Approve and feature
							</Button>
							<Button
								variant="primary"
								icon={<CheckIcon />}
								loading={busy === "approve"}
								disabled={busy !== null}
								onClick={() => props.onApprove(false)}
							>
								Approve
							</Button>
						</>
					) : outcome ? (
						props.remaining > 0 ? (
							<Button variant="primary" icon={<ArrowRightIcon />} onClick={props.onNext}>
								Next submission
							</Button>
						) : (
							<span className="sr-position">All caught up</span>
						)
					) : mode === "done" ? (
						<Button
							variant="secondary"
							icon={<ArrowCounterClockwiseIcon />}
							loading={busy === "reopen"}
							disabled={busy !== null}
							onClick={props.onReopen}
						>
							Move back to review
						</Button>
					) : null}
				</div>
			</div>

			<div className="sr-doc">
				<div className="sr-intro">
					<Text as="h2" variant="heading2">
						{draft.title || "Untitled site"}
					</Text>
					<p className="sr-intro-meta">
						{isHttpUrl(draft.url) && (
							<Link href={draft.url} target="_blank" rel="noreferrer noopener">
								{displayHost(draft.url)}
								<Link.ExternalIcon />
							</Link>
						)}
						<span>Submitted {formatDate(submission.createdAt, "long")}</span>
					</p>
				</div>

				<Checks check={check} duplicate={duplicate} shot={lightShot} hasScreenshot={Boolean(lightFile)} mode={mode} />

				{outcome && <Result outcome={outcome} site={site} title={draft.title} />}
				{!outcome && mode === "done" && (
					<Banner
						variant="secondary"
						icon={<ArchiveIcon weight="fill" />}
						title={entry ? `Listed in the showcase as ${entry.slug}` : "Archived"}
						description={submission.notes || (entry ? undefined : "No Showcase entry uses its screenshot.")}
						action={
							entry ? (
								<LinkButton
									variant="secondary"
									size="sm"
									icon={<FileTextIcon />}
									href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(entry.id)}`}
								>
									Open the entry
								</LinkButton>
							) : undefined
						}
					/>
				)}

				<section className="sr-section" aria-labelledby={`${submission.id}-shot`}>
					<div className="sr-section-head">
						<Text as="h3" variant="heading3" id={`${submission.id}-shot`}>
							Screenshot
						</Text>
						{darkFile && (
							<Tabs
								variant="segmented"
								size="sm"
								value={dark ? "dark" : "light"}
								onValueChange={(value) => setDark(value === "dark")}
								tabs={[
									{ value: "light", label: <IconLabel icon={<SunIcon />} label="Light" /> },
									{ value: "dark", label: <IconLabel icon={<MoonIcon />} label="Dark" /> },
								]}
							/>
						)}
					</div>
					<LayerCard className="sr-shot-card">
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
								<div className="sr-shot-empty">
									{!lightFile ? (
										<Text variant="secondary">No screenshot</Text>
									) : mediaFailed[lightFile.mediaId] ? (
										<Text variant="secondary">Couldn't load the screenshot. Reload the page to try again.</Text>
									) : (
										<Loader aria-label="Loading screenshot" />
									)}
								</div>
							)}
						</div>
					</LayerCard>
					<Text variant="secondary">Cropped to 16:10, the way showcase cards show it.</Text>
				</section>

				<section className="sr-section" aria-labelledby={`${submission.id}-details`}>
					<Text as="h3" variant="heading3" id={`${submission.id}-details`}>
						Details
					</Text>
					<LayerCard className="sr-card">
						<div className="sr-form">
							<Input
								label="Site name"
								value={draft.title}
								readOnly={!editable}
								onChange={(event) => props.onEdit({ title: event.target.value })}
							/>
							<Input
								label="Site URL"
								type="url"
								value={draft.url}
								readOnly={!editable}
								description={draft.url !== site.url && site.url ? `Submitted as ${site.url}` : undefined}
								onChange={(event) => props.onEdit({ url: event.target.value })}
							/>
							<div className="sr-form-wide">
								<InputArea
									label="Description"
									rows={3}
									value={draft.description}
									readOnly={!editable}
									variant={descriptionLength > DESCRIPTION_MAX ? "error" : "default"}
									description={`${descriptionLength}/${DESCRIPTION_MAX} characters`}
									onValueChange={(value) => props.onEdit({ description: value })}
								/>
							</div>
							<Select
								label="Category"
								value={draft.category}
								disabled={!editable}
								description={
									site.category && !categories.includes(site.category) ? `Submitted as ${site.category}` : undefined
								}
								items={[
									{ label: "No category", value: "" },
									...categories.map((category) => ({ label: category, value: category })),
								]}
								onValueChange={(value) => props.onEdit({ category: typeof value === "string" ? value : "" })}
							/>
						</div>
					</LayerCard>
				</section>

				<section className="sr-section" aria-labelledby={`${submission.id}-about`}>
					<Text as="h3" variant="heading3" id={`${submission.id}-about`}>
						About the submission
					</Text>
					<LayerCard className="sr-card">
						<dl className="sr-facts">
							<div>
								<dt>Submitted by</dt>
								<dd>
									{site.name || "Unknown"}
									{site.email && (
										<>
											{" · "}
											<Link href={`mailto:${encodeURIComponent(site.email)}`}>{site.email}</Link>
										</>
									)}
								</dd>
							</div>
							{site.migratedFrom && (
								<div>
									<dt>Moved from</dt>
									<dd>{site.migratedFrom}</dd>
								</div>
							)}
							<div>
								<dt>Submitted</dt>
								<dd>{formatDate(submission.createdAt, "long")}</dd>
							</div>
						</dl>
						{site.story && (
							<div className="sr-story">
								<p className="sr-story-label">What they built, and why EmDash</p>
								<blockquote className="sr-quote">
									{site.story.split(/\n\s*\n/).map((paragraph, index) => (
										<p key={index}>{paragraph.trim()}</p>
									))}
								</blockquote>
							</div>
						)}
					</LayerCard>
				</section>
			</div>
		</section>
	);
}

function IconLabel(props: { icon: React.ReactNode; label: string }) {
	return (
		<span className="sr-tab">
			{props.icon}
			{props.label}
		</span>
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
	const badges: { label: string; tone: "success" | "warning" | "error" | "neutral"; title?: string }[] = [];
	const notes: string[] = [];

	if (check === undefined || check === "loading") {
		badges.push({ label: "Checking the site…", tone: "neutral" });
	} else if ("failed" in check) {
		badges.push({ label: "Couldn't check the site", tone: "warning" });
		notes.push(check.failed);
	} else if (!check.reachable) {
		badges.push({ label: "Not reachable", tone: "error" });
		notes.push(check.error ?? `The site answered HTTP ${check.httpStatus}.`);
	} else {
		badges.push({ label: "Live", tone: "success" });
		if (check.emdash === "yes") {
			badges.push({ label: "Runs EmDash", tone: "success", title: check.evidence.join("\n") });
		} else if (check.emdash === "maybe") {
			badges.push({ label: "Might run EmDash", tone: "warning" });
			notes.push(`${check.evidence.join(". ")}.`);
		} else {
			badges.push({ label: "No sign of EmDash", tone: "error" });
		}
	}
	if (mode === "queue") {
		if (duplicate) {
			badges.push({ label: "Already listed", tone: "error" });
			notes.push(
				duplicate.status === "draft"
					? `There's an unpublished draft for this site, "${duplicate.slug}".`
					: `The showcase lists this site as "${duplicate.slug}".`,
			);
		} else {
			badges.push({ label: "Not listed yet", tone: "success" });
		}
	}
	if (!hasScreenshot) {
		badges.push({ label: "No screenshot", tone: "error" });
	} else if (shot?.width && shot.height) {
		const ratio = Math.abs(shot.width / shot.height - 1.6) < 0.01;
		const big = shot.width >= SUGGESTED_WIDTH && shot.height >= SUGGESTED_HEIGHT;
		badges.push({ label: `Screenshot ${shot.width} × ${shot.height}`, tone: ratio && big ? "success" : "warning" });
		if (!(ratio && big)) notes.push(`Cards use 16:10 at ${SUGGESTED_WIDTH} × ${SUGGESTED_HEIGHT} or larger.`);
	}

	const icons = { success: CheckCircleIcon, warning: WarningIcon, error: WarningCircleIcon, neutral: undefined };
	return (
		<div className="sr-checks">
			<ul className="sr-badges" aria-label="Checks">
				{badges.map((badge) => (
					<li key={badge.label} title={badge.title}>
						<Badge variant={badge.tone} icon={icons[badge.tone]}>
							{badge.label}
						</Badge>
					</li>
				))}
			</ul>
			{notes.map((note) => (
				<Text key={note} variant="secondary">
					{note}
				</Text>
			))}
		</div>
	);
}

function Result(props: { outcome: Outcome; site: ReturnType<typeof siteFields>; title: string }) {
	const { outcome, site, title } = props;
	const approved = outcome.kind === "approved";
	return (
		<div role="status">
			<Banner
				variant={approved ? "default" : "secondary"}
				icon={approved ? <CheckCircleIcon weight="fill" /> : <TrashIcon weight="fill" />}
				title={approved ? `Approved${outcome.featured ? " and featured" : ""}` : "Rejected"}
				description={
					approved
						? SHOWCASE_OPEN
							? "It's published in the showcase."
							: "It's published, and /showcase lists it once the showcase opens."
						: "The submission and its screenshots are deleted."
				}
				action={
					<>
						{approved && (
							<LinkButton
								variant="secondary"
								size="sm"
								icon={<FileTextIcon />}
								href={`/_emdash/admin/content/${COLLECTION}/${encodeURIComponent(outcome.entryId)}`}
							>
								Open the entry
							</LinkButton>
						)}
						{site.email && (
							<LinkButton
								variant="secondary"
								size="sm"
								icon={<EnvelopeSimpleIcon />}
								href={replyEmail(outcome, site, title || site.title)}
							>
								Email {site.name || site.email}
							</LinkButton>
						)}
					</>
				}
			/>
		</div>
	);
}

export const pages: PluginAdminExports["pages"] = {
	"/": ReviewPage,
};
