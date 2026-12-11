# Contributing

Pull requests for both **course question pools** and **code/tests** are welcome.

## Submitting a course pool

1. Put your JSON file in `public/community/<course-name>.json`.
2. Only submit questions you wrote yourself or openly licensed material. Do not commit copyrighted lecture slides or exam PDFs.
3. Add the pool entry to `public/community/index.json` (use a relative path like `"community/your-pool.json"`).
4. Validate everything locally before opening a PR:
   ```bash
   npm run validate-pool -- public/community/index.json --strict
   ```
   Try to include at least 2 differently worded questions per `conceptId` so spaced retries test the concept instead of repeating the same sentence.

## Contributing code

```bash
npm install
npm run lint
npm test
npm run validate-pool -- public/community/index.json --strict
npm run build
```

A few ground rules:
- Keep the practice app 100% static/client-side (no required login, no tracking, no hardcoded keys).
- Add tests in `tests/` when changing engine, parser, or CLI behavior.
- Keep both English and French strings updated in `src/utils/i18n.ts`.

All contributions are licensed under the [MIT License](./LICENSE).
