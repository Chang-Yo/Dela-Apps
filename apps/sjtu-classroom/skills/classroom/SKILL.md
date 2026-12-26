---
name: classroom
description: 查询交大课堂视频回放、课程和录播节次，按时间读语音文稿、引用播放位置或导出字幕。Find SJTU classroom recordings, read a transcript, cite time ranges and export transcripts.
---

Discover this app's MCP tools with tool_search. Use list_classroom_courses, then list_classroom_videos for a course. Read the requested range in seconds with read_classroom_transcript. Pass courseId for a playback citation. Follow nextOffset for the same time range or nextStartSeconds to advance. Distinguish unavailable transcripts from empty intervals. Include course, recording and a clickable timestamp using the returned playback link verbatim. A link opens locally for the signed-in account.

Use download_classroom_transcripts only at the user's request. The user selects a local folder in Delion. Report existing files and unavailable transcripts separately. For authorization errors ask the user to open Classroom in Delion and sign in. Never read credentials or run login scripts.
