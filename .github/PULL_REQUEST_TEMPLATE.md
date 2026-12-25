## Summary
Briefly describe what this PR changes and why.

## Type of Change
- [ ] Community starter pool (`public/community/`, CC BY 4.0 original content)
- [ ] Bug fix
- [ ] Feature / UX improvement
- [ ] Translation (`src/utils/i18n.ts`)
- [ ] Psychometrics / benchmark / CLI tooling
- [ ] Documentation

## Verification Checklist
- [ ] `npm run lint` passes
- [ ] `npm test` passes (including `tests/offlineGate.test.ts` and frozen backup fixtures)
- [ ] `npm run validate-pool -- public/community/index.json --strict` passes
- [ ] `npm run build && npm run check-dist` passes
- [ ] If adding a community deck: confirmed all questions are original / openly licensed (no copyrighted exams)
