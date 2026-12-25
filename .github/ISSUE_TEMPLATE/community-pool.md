---
name: Submit a Community Course Pool
about: Propose or share a new open-source university course MCQ pool
title: "[Pool] <University / Level> - <Course Name>"
labels: community-pool
---

## Course Details
- **Course / Subject:**
- **University / Level (optional):**
- **Language:** EN / FR
- **Number of questions & topics:**

## Validation Checklist
- [ ] All questions are original or openly licensed under **CC BY 4.0** (no copyrighted slides/past exams)
- [ ] Passed `npm run validate-pool -- <file.json> --strict`
- [ ] Concept twins (`conceptId`) included where possible
- [ ] Checked strictly-longest key rate (`npm run validate-pool -- <file.json> --pipeline`)
