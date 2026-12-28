import { bindings, defineConfig, exports } from "cf/config";

const WORKER_NAME = "emdashcms-com";

// Storage is always named by ID or bucket name, so a deploy never creates a new one.
const productionEnv = {
	DB: bindings.d1({
		name: "emdashcms-com",
		id: "bf5bdaf9-ea37-45b1-bca4-b40e4e8e729f",
	}),
	MEDIA: bindings.r2({ name: "emdashcms-com-media" }),
	// Astro sessions
	SESSION: bindings.kv({ id: "9454de3209114084873c876d888b3bbb" }),
	// Co-editing rooms, one per entry being edited
	EMDASH_ROOMS: bindings.durableObject({
		worker: WORKER_NAME,
		exportName: "EmDashRoom",
	}),
	// Cloudflare Access application for the admin. The value is set on the Worker, not here.
	CF_ACCESS_AUDIENCE: bindings.secret(),
};

// All previews share these resources. Never point one at a production resource.
const previewEnv = {
	DB: bindings.d1({
		name: "emdashcms-com-preview",
		id: "dd77a14c-12c5-40a9-a71e-c1599133939e",
	}),
	MEDIA: bindings.r2({ name: "emdashcms-com-media-preview" }),
	SESSION: bindings.kv({ id: "9beefb52471945f187e4f646ac4ecc1c" }),
	// No deploy step migrates the preview database, so previews migrate it themselves.
	EMDASH_MIGRATIONS_MODE: bindings.text("auto"),
	// EMDASH_ROOMS is left out on purpose: the binding always reaches the production
	// Worker's rooms, even from a preview. Without it, the editor allows one person at a time.
};

// `isPreview` is true for `cf previews deploy`, which Workers Builds runs for pull requests.
export default defineConfig(({ isPreview }) => ({
	accountId: "1f74638c495bc9f0330ce5c8e64c1b6b",
	worker: {
		name: WORKER_NAME,
		entrypoint: "./src/worker.ts",
		compatibilityDate: "2026-02-24",
		compatibilityFlags: ["nodejs_compat"],
		domains: ["beta.emdashcms.com", "www.emdashcms.com", "emdashcms.com"],
		// Serve Worker Previews on workers.dev, so pull requests get a preview link.
		previewUrls: true,
		// Pin the Worker to a CF data center near the D1 primary (ENAM / us-east-1).
		placement: { region: "aws:us-east-1" },
		env: {
			...(isPreview ? previewEnv : productionEnv),
			// Worker Loader for plugin sandboxing
			LOADER: bindings.workerLoader(),
		},
		exports: {
			EmDashRoom: exports.durableObject({ storage: "sqlite" }),
		},
	},
}));
