/**
 * Showcase review plugin (inline, site-local).
 *
 * Adds a "Showcase review" page to the admin: the submission queue on one screen, with each
 * screenshot, checks on the live site, editable details, and approve or reject buttons.
 *
 * Built from Kumo components, the same ones the rest of the admin uses.
 *
 * The page does its reads and writes in the browser as the signed-in maintainer, through the forms
 * plugin's admin routes and the content API. This plugin's one route checks a submitted site, which
 * the browser can't fetch across origins.
 */

import { definePlugin, PluginRouteError } from "emdash";
import type { PluginDefinition } from "emdash";
import { checkSite } from "./check-site";

const definition: PluginDefinition = {
	id: "showcase-review",
	version: "0.1.0",
	capabilities: ["network:request"],
	allowedHosts: ["*"],

	routes: {
		/* Private, so only admins can make the site fetch arbitrary URLs. */
		"check-site": {
			handler: async (ctx) => {
				const url = (ctx.input as { url?: unknown } | undefined)?.url;
				if (typeof url !== "string" || !url) throw PluginRouteError.badRequest("Pass the site's url.");
				if (!ctx.http) throw PluginRouteError.internal("Network access isn't available to this plugin.");
				return checkSite(url, ctx.http);
			},
		},
	},

	admin: {
		pages: [{ path: "/", label: "Showcase review", icon: "inbox" }],
	},
};

export function createPlugin() {
	return definePlugin(definition);
}

export default createPlugin;
