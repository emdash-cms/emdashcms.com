# EmDash Marketing Template (Cloudflare)

A conversion-focused landing page template built with [EmDash](https://github.com/emdash-cms/emdash) and deployed on Cloudflare Workers with D1 and R2. Modular content blocks let you assemble pages from reusable sections without touching code.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/emdash-cms/templates/tree/main/marketing-cloudflare)

![Marketing template homepage](https://raw.githubusercontent.com/emdash-cms/emdash/main/assets/templates/marketing/latest/homepage-light-desktop.jpg)

## What's Included

- Hero section with CTAs
- Feature grid
- Testimonials
- Pricing cards
- FAQ accordion
- Contact form with validation
- SEO metadata and JSON-LD
- Dark/light mode

## Pages

| Page | Route |
|---|---|
| Homepage | `/` |
| Pricing | `/pricing` |
| Contact | `/contact` |
| 404 | fallback |

## Screenshots

| | Desktop | Mobile |
|---|---|---|
| Light | ![homepage light desktop](https://raw.githubusercontent.com/emdash-cms/emdash/main/assets/templates/marketing/latest/homepage-light-desktop.jpg) | ![homepage light mobile](https://raw.githubusercontent.com/emdash-cms/emdash/main/assets/templates/marketing/latest/homepage-light-mobile.jpg) |
| Dark | ![homepage dark desktop](https://raw.githubusercontent.com/emdash-cms/emdash/main/assets/templates/marketing/latest/homepage-dark-desktop.jpg) | ![homepage dark mobile](https://raw.githubusercontent.com/emdash-cms/emdash/main/assets/templates/marketing/latest/homepage-dark-mobile.jpg) |

## Infrastructure

- **Runtime:** Cloudflare Workers
- **Database:** D1
- **Storage:** R2
- **Framework:** Astro with `@astrojs/cloudflare`

## Local Development

```bash
pnpm install
pnpm dev
```

## Deploying

The [Cloudflare CLI](https://developers.cloudflare.com/cf/) (`cf`) builds and deploys the Worker from the settings in `cloudflare.config.ts`. Workers Builds deploys `main`. To deploy by hand, sign in with `pnpm cf auth login`, then run:

```bash
pnpm run deploy
```

Every storage binding names an existing resource, and `--no-provision` makes a deploy fail instead of creating a new one.

Production doesn't apply EmDash migrations itself. Before you deploy an EmDash upgrade, check the production database, then run the same command without `--status` to migrate it:

```bash
pnpm emdash migrate --status --cloudflare-config cloudflare.config.ts
```

Or click the deploy button above to set up the project in your Cloudflare account.

## Pull request previews

Workers Builds runs `npx cf previews deploy` for every branch in this repository and comments the preview link on the pull request. Links are public. Pull requests from forks aren't built.

Previews share one D1 database, R2 bucket and KV namespace, set in `previewEnv` in `cloudflare.config.ts` and separate from production. When you add a binding to the site, add it to `previewEnv` too, pointed at a preview resource. Previews apply EmDash migrations themselves, and content edits show up in every preview.

Co-editing is off in previews, because a Durable Object binding in `cloudflare.config.ts` always reaches the production Worker's rooms.

A new preview database starts without content. Load the content from `seed/seed.json` once, using any preview link:

```bash
curl -X POST "$PREVIEW_URL/_emdash/api/setup" -H "Content-Type: application/json" -H "X-EmDash-Request: 1" -d '{"title":"EmDash","includeContent":true}'
```

The admin needs Cloudflare Access, which doesn't cover preview links, so signing in there fails with a 401 error.

## See Also

- [Node.js variant](../marketing) -- same template using SQLite and local file storage
- [All templates](../)
- [EmDash documentation](https://github.com/emdash-cms/emdash/tree/main/docs)
