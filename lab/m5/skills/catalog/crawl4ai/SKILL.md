---
name: crawl4ai
description: Read HTML tables, lists or dense articles as compact structured text.
---

# Local HTML conversion
Use fetch_url with mode crawl4ai on a public HTML URL or source ID. This uses the bundled Crawl4AI CustomHTML2Text converter after the normal network and page checks. It makes no external model calls.
Use find with a distinctive row label. Compare the row with its header, units and footnotes. Use next_offset for the following passage, keeping the same mode. For an empty script shell use browser instead. Do not infer missing cells, crawl recursively or ask for credentials.
