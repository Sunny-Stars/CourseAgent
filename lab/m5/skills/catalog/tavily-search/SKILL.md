---
name: tavily-search
description: Find a fact or primary source with targeted queries and extract a passage.
---

# Pinpoint a source
Use web_search if offered. Check the tool's provider label. Use a distinctive phrase and one discriminating condition, possibly site: for a known publisher. Start with limit 3. Use advanced depth only when basic results lack the required context.
Follow the strongest source ID via fetch_url with find. For public pages, mode extract is useful if direct text is incomplete and that mode is available. Keep the subject and unit beside each value. A snippet may discuss a different event.
If search times out or is unavailable, read a known URL, then follow an observed link. Do not repeat failing requests or invent page paths. Never put secrets into queries. Finish when supported.
