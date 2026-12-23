# Barton Hills Elementary PTA Website

The official website for the Barton Hills Elementary PTA, built with React Router 7 and deployed on Cloudflare Workers.

## Stack

- React Router 7 (SSR)
- Cloudflare Workers
- Tailwind CSS v4
- TypeScript

## Development

Install dependencies:

```bash
pnpm install
```

Start the dev server:

```bash
pnpm dev
```

The site will be available at `http://localhost:5173`.

## Commands

| Command            | Description                          |
| ------------------ | ------------------------------------ |
| `pnpm dev`         | Local dev server with HMR            |
| `pnpm build`       | Production build                     |
| `pnpm prod:deploy` | Build + deploy to Cloudflare Workers |
| `pnpm typecheck`   | Full type check                      |
| `pnpm preview`     | Build + local preview                |

## Deployment

Dev, build and deploy use the [`cf` CLI](https://developers.cloudflare.com/cf/). The Worker is configured in `cloudflare.config.ts`. Run `pnpm exec cf auth login` once before your first deploy.

```bash
pnpm prod:deploy   # production Worker
pnpm stage:deploy  # stage Worker (--mode stage)
```
