import cloudflare from "@astrojs/cloudflare";
import { cacheCloudflare } from "@astrojs/cloudflare/cache";
import react from "@astrojs/react";
import { access, d1, r2 } from "@emdash-cms/cloudflare";
import { formsPlugin } from "@emdash-cms/plugin-forms";
import icon from "astro-iconset";
import { defineConfig, fontProviders } from "astro/config";
import emdash from "emdash/astro";

// Preview builds: `cf previews deploy` sets CLOUDFLARE_PREVIEW_BUILD, and Workers Builds
// sets WORKERS_CI_BRANCH to a branch other than main.
const { CLOUDFLARE_PREVIEW_BUILD, WORKERS_CI_BRANCH } = process.env;
const isPreviewBuild =
	CLOUDFLARE_PREVIEW_BUILD === "true" || (!!WORKERS_CI_BRANCH && WORKERS_CI_BRANCH !== "main");

export default defineConfig({
	site: "https://emdashcms.com",
	output: "server",
	adapter: cloudflare(),
	cache: {
		provider: cacheCloudflare(),
	},
	image: {
		layout: "constrained",
		responsiveStyles: true,
	},
	vite: {
		ssr: {
			optimizeDeps: {
				exclude: ["emdash/ui"],
				// Pre-bundle so it isn't discovered mid-render, which would trigger
				// a Vite dep re-optimization and break in-flight worker imports
				// under the Cloudflare dev runner (workerd).
				include: ["astro-iconset/components", "opentype.js"],
			},
		},
	},
	integrations: [
		react(),
		icon({
			// Only ship the Phosphor icons actually referenced in templates,
			// not the full @iconify-json/ph set (which adds megabytes to the
			// deployed worker bundle).
			include: {
				ph: [
					"app-window",
					"browsers",
					"chart-bar",
					"clock",
					"cloud",
					"check",
					"check-circle",
					"code",
					"copy",
					"currency-dollar",
					"envelope",
					"globe",
					"heart",
					"lifebuoy",
					"lightning",
					"lock",
					"puzzle-piece",
					"shield-check",
					"sparkle",
					"star",
					"users-three",
				],
			},
		}),
		emdash({
			// Known at build time so Astro's image service resizes media from this origin.
			// Previews leave it out, so they use their own address and never link to production media.
			siteUrl: isPreviewBuild ? undefined : "https://emdashcms.com",
			database: d1({ binding: "DB", session: "auto" }),
			// Apply core migrations with `emdash migrate` before deploying, rather
			// than on the first request; pending migrations make the site answer 503.
			migrations: { runtime: "check" },
			storage: r2({ binding: "MEDIA" }),
			// Real-time co-editing. Rooms run in the EMDASH_ROOMS Durable Object (cloudflare.config.ts).
			coEditing: true,
			// Cloudflare Access for admin UI auth.
			// AUD is read at runtime from CF_ACCESS_AUDIENCE (a Worker secret).
			// MCP + OAuth paths are bypassed by a separate Access app so EmDash's
			// own OAuth flow remains intact.
			auth: access({
				teamDomain: "cf-emdash-cms.cloudflareaccess.com",
				autoProvision: true,
				defaultRole: 30, // Author; first user auto-promoted to Admin
			}),
			plugins: [
				formsPlugin(),
				{
					id: "marketing-blocks",
					version: "0.1.0",
					// Absolute file:// URL so the virtual emdash/plugins module
					// can resolve this at build time (relative paths fail because
					// the virtual module has no on-disk location to anchor them).
					entrypoint: new URL("./src/plugins/marketing-blocks/index.ts", import.meta.url).href,
				},
				{
					id: "blog-figures",
					version: "0.1.0",
					entrypoint: new URL("./src/plugins/blog-figures/index.ts", import.meta.url).href,
				},
				{
					id: "showcase-review",
					version: "0.1.0",
					entrypoint: new URL("./src/plugins/showcase-review/index.ts", import.meta.url).href,
					// The admin's Showcase review page. See src/plugins/showcase-review/admin.tsx.
					adminEntry: new URL("./src/plugins/showcase-review/admin.tsx", import.meta.url).href,
					adminPages: [{ path: "/", label: "Showcase review", icon: "inbox" }],
					capabilities: ["network:request"],
					allowedHosts: ["*"],
				},
			],
		}),
	],
	fonts: [
		{
			provider: fontProviders.google(),
			name: "Inter",
			cssVariable: "--font-sans",
			weights: [400, 500, 600, 700, 800],
			fallbacks: ["sans-serif"],
		},
	],
	devToolbar: { enabled: false },
});
