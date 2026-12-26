import { ready } from '@dela-agent/sdk/client';
import type { FileResource } from '@dela-agent/sdk';
import type {
  ClassroomVideo,
  VideoCourse,
  VideoTranscript,
  VideoStream,
  VideoDownload,
} from '../contract';

export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const values = new Map<string, string>();
export const preferences = {
  getItem(key: string) {
    return values.get(key) ?? null;
  },
  setItem(key: string, value: string) {
    values.set(key, value);
    void ready.then((api) => api.host.storage.set(key, value)).catch(() => {});
  },
  removeItem(key: string) {
    values.delete(key);
    void ready.then((api) => api.host.storage.delete(key)).catch(() => {});
  },
  async load(key: string) {
    const value = await (await ready).host.storage.get<string>(key);
    if (value !== null) values.set(key, value);
    else values.delete(key);
  },
};
export const classroomClient = {
  async courses() {
    const { backend } = await ready;
    const list = await backend.call<VideoCourse[]>('courses');
    await Promise.all(
      ['dela.classroom.volume', 'dela.classroom.rate', 'dela.classroom.preferences'].map(
        preferences.load,
      ),
    );
    return list;
  },
  async connect() {
    return (await ready).backend.call<{ ok: true } | { ok: false; error: string }>('connect');
  },
  async videos(courseId: number) {
    return (await ready).backend.call<ClassroomVideo[]>('videos', courseId);
  },
  async streams(videoId: number) {
    const { backend } = await ready;
    const [streams] = await Promise.all([
      backend.call<VideoStream[]>('streams', videoId),
      preferences.load('dela.classroom.progress.' + videoId),
    ]);
    return streams;
  },
  async transcript(videoId: number) {
    return (await ready).backend.call<VideoTranscript | null>('transcript', videoId);
  },
  async exportTranscript(input: { videoId: number; title: string }) {
    return (await ready).backend.call<{ saved: FileResource | null }>('exportTranscript', input);
  },
  async download(input: { videoId: number; view: number; name: string }) {
    return (await ready).backend.call<void>('download', input);
  },
  async downloads() {
    return (await ready).backend.call<VideoDownload[]>('downloads');
  },
  async cancelDownload(id: string) {
    return (await ready).backend.call<void>('cancelDownload', id);
  },
  async revealDownload(id: string) {
    return (await ready).backend.call<void>('revealDownload', id);
  },
};
