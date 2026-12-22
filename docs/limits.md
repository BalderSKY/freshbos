# Size limits

Each business's books live in one database that answers one request at a time. So that a single
record can't hold enough text or rows to make every page wait while it's read, Freshbos caps the
size of what is saved. The limits are far above what real invoices, imports and time billing
produce. Saving something past a limit fails with a message naming the field, and nothing is
written.

## Text and rows you save

These apply to invoices, estimates, credits, bills, expenses, clients, items and every other record,
whether saved in the app, through the API, a connected app or MCP.

| What                                                                                 | Limit                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------- |
| Names, vendors, organizations, emails, phone numbers, titles, references, PO numbers | 500 characters                        |
| Tax names                                                                            | 500 characters                        |
| Invoice, estimate, credit and bill numbers                                           | 100 characters, no control characters |
| A line's name                                                                        | 1,000 characters                      |
| Notes, terms, memos, descriptions (a line's too)                                     | 100,000 characters                    |
| Lines on one invoice, estimate, credit or bill                                       | 5,000                                 |
| Invoices a recurring invoice template makes ("How many")                             | 1,000 (or 0 for no end)               |
| How far back a retainer or recurring expense may start                               | 10 years                              |

For comparison: a grouped time line lists each entry's date, hours and note on its own row, so
100,000 characters is a few thousand time entries in one line. Rich text in proposals and agreements
keeps its own limit of 100,000 characters per section, and nests at most 32 tags deep.

Records imported from FreshBooks keep what FreshBooks had. The limits apply when such a record is
saved again.

## Bank statements

| What                       | Limit                   |
| -------------------------- | ----------------------- |
| Rows in one statement      | 10,000                  |
| Columns in a CSV statement | 100                     |
| A payee (merchant) cell    | Cut to 500 characters   |
| A description cell         | Cut to 2,000 characters |

Transfer suggestions between your accounts compare up to the 200 most recent unmatched transactions
of each amount in each direction. Duplicate checks score a row against at most 100 others of the
same amount within the date window, and the Expenses page's duplicate review scores at most 20,000
pairs of each amount.

## PDFs

A very long note or description in a PDF wraps at 500 characters a line, and a document stops at
200 pages. Agreement PDFs load at most 25 MB of images. A drawn signature can be at most 1,200 ×
1,200 pixels (the signature pad draws 600 × 160). If an agreement's signed PDF can't be made five
times, the background job stops retrying it (the signature and the agreement's status are kept).

## Background jobs

Recurring expenses and retainers catch up on missed periods 24 at a time, for up to 25 templates
each time the background job runs (every second or so while there is a backlog), like recurring
invoices.

## Receipt scanning

Each team member can start up to 120 scans an hour (each one is a paid call to your AI provider).
Receipts emailed in aren't counted. Likewise, **Categorize now** in Settings → AI can be run 60 times
an hour by each member; the categorizing that runs by itself isn't counted. Files over 8 MB, and file types that can't be read, are turned
down before the file is read.
