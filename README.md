# ΕΚΤΟΣ ΣΕΖΟΝ (Off Season)

Co-op psychological horror for the browser (Three.js + TypeScript + Vite). Live at
<https://gfarma.github.io/ektos-sezon/>.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5180
```

## Check and build

```bash
npm run check      # types + lint + project rules (exit code)
npm run build      # check + production build into dist/
npm run preview    # serve dist/ on http://localhost:4173
npm run test:e2e   # Playwright end-to-end tests
```

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`: `npm ci`, `npm run build`, upload `dist/` to GitHub Pages.

## Documents

- `PLAN.md` — the plan in plain Greek.
- `SPEC.md` — architecture, names, rules, acceptance criteria.
- `DECISIONS.md` — design choices not covered by the brief.
- `ASSETS_LICENSES.md` — source and licence of every downloaded asset.
