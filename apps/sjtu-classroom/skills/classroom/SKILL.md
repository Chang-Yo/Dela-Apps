---
name: classroom
description: Find SJTU classroom recordings, cite time ranges and export transcripts using the installed Classroom app.
---

Discover this app's MCP tools with tool_search. Use list_classroom_courses, then list_classroom_videos for a course. Read the requested range in seconds with read_classroom_transcript. Pass courseId for a playback citation. Follow nextOffset for the same time range or nextStartSeconds to advance. Distinguish unavailable transcripts from empty intervals. Include course, recording and a clickable timestamp using the returned playback link verbatim. A link opens locally for the signed-in account.

Use download_classroom_transcripts only at the user's request. The user selects a local folder in Dela. Report existing files and unavailable transcripts separately. For authorization errors ask the user to open Classroom in Dela and sign in. Never read credentials or run login scripts.
