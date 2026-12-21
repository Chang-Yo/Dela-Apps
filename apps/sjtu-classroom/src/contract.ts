export interface VideoCourse {
  id: number;
  code: string;
  name: string;
}
export interface ClassroomVideo {
  id: number;
  start: string;
  end: string;
  room: string;
  period: string;
}
export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
}
export interface VideoTranscript {
  videoId: number;
  segments: TranscriptSegment[];
}
export interface VideoStream {
  view: number;
  duration: number;
  /** dela-resource 播放代理地址（token 在本次应用运行期间有效），界面只作 video.src 使用。 */
  playbackUrl: string;
}
export interface VideoDownload {
  id: string;
  name: string;
  received: number;
  total: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}
