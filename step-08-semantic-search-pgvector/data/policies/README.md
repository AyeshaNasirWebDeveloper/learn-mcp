# Sample sales policies (Step 08)

Fictional policies for the two test companies, loaded by `npm run embed`.
One folder per company, one Markdown file per document. The file name is the
`document_id`; the first `# ` line is the title; every other non-empty line is
ONE rule (one passage, cited by its number).

| Folder | Company in the bootcamp | Tier | Discount limit |
| --- | --- | --- | --- |
| `alpha-traders/` | Alpha Traders Admin company (Claude) | shared | 15% |
| `beta-retail/` | Beta Retail Admin company (ChatGPT) | dedicated | 10% (lower on purpose) |

The same question asked by each company must get that company's own rule.
