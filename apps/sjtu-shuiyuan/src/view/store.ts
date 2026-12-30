import type { PageContext } from '@dela-agent/sdk/client';
// 水源页的界面状态；帖子、列表与计数在查询缓存里（use-shuiyuan.ts）。
import { create } from 'zustand';
import type { ShuiyuanFeed, ShuiyuanTopicSummary } from '../contract';

export type ListSelection =
  | ShuiyuanFeed
  | { kind: 'bookmarks' }
  | { kind: 'messages' }
  | { kind: 'notifications' };

export type Reading = { topicId: number; postNumber: number | null };

export type ReplyTarget = { postNumber: number; username: string };

type Draft = { text: string; target: ReplyTarget | null };

/** 已读记录：topicId → 打开该帖时的最后活动时间（ISO）。 */
type ReadMarks = Record<string, string>;

interface ShuiyuanUi {
  list: ListSelection;
  reading: Reading | null;
  /** 经帖内链接一路打开的来路，返回时逐级回到点链接的那一楼；从列表或外部打开时清空。 */
  trail: readonly Reading[];
  readMarks: Readonly<ReadMarks>;
  /** 回复草稿按帖子在本次运行内记忆：返回信息流或切帖后回来仍在。 */
  drafts: Readonly<Record<number, Draft>>;
  /** 每个主题的草稿修订序号，用于防止旧回复成功后清空发送期间新编辑的草稿。 */
  draftVersions: Readonly<Record<number, number>>;
  /** 进行中的回复发送计数（按主题保存），防止卸载重开后重复提交。 */
  submittingReplies: Readonly<Record<number, number>>;
  /** 进行中的附件上传任务（按主题保存），防止卸载重开后绕过发送保护。 */
  pendingUploads: Readonly<Record<number, readonly string[]>>;
  /** 已上传附件 upload:// → 站点地址，撰写框据此即时显示真图。 */
  uploads: Readonly<Record<string, string>>;
}

const READ_STORAGE_KEY = 'dela.shuiyuan.read';
const READ_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const UPLOAD_PLACEHOLDER_PATTERN = /\[上传中：[^\]\n]+…\]\((?:#upload-[A-Za-z0-9-]+)?\)/;

let currentSessionEpoch = 0;
let nextUploadSeq = 0;

export function getSessionEpoch(): number {
  return currentSessionEpoch;
}

export function isCurrentSession(epoch: number): boolean {
  return epoch === currentSessionEpoch;
}

export function nextUploadTaskId(): string {
  nextUploadSeq += 1;
  return String(nextUploadSeq);
}

export function hasUploadPlaceholder(text: string): boolean {
  return UPLOAD_PLACEHOLDER_PATTERN.test(text);
}

let storage: PageContext['host']['storage'] | undefined;
export async function restoreReadMarks(hostStorage: PageContext['host']['storage']) {
  storage = hostStorage;
  const readMarks = await loadReadMarks(hostStorage);
  useShuiyuan.setState({ readMarks });
}
export async function clearSession() {
  currentSessionEpoch += 1;
  useShuiyuan.setState(useShuiyuan.getInitialState(), true);
  await storage?.delete(READ_STORAGE_KEY);
}
async function loadReadMarks(hostStorage: PageContext['host']['storage']): Promise<ReadMarks> {
  try {
    const parsed: unknown = await hostStorage.get(READ_STORAGE_KEY);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const cutoff = Date.now() - READ_RETENTION_MS;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && new Date(entry[1]).getTime() > cutoff,
      ),
    );
  } catch {
    return {};
  }
}

export const useShuiyuan = create<ShuiyuanUi>(() => ({
  list: { kind: 'latest' },
  reading: null,
  trail: [],
  readMarks: {},
  drafts: {},
  draftVersions: {},
  submittingReplies: {},
  pendingUploads: {},
  uploads: {},
}));

export function markTopicRead(topicId: number, seen: string): void {
  if (useShuiyuan.getState().readMarks[topicId] === seen) return;
  const readMarks = { ...useShuiyuan.getState().readMarks, [topicId]: seen };
  useShuiyuan.setState({ readMarks });
  // 存储暂不可用时只在本次运行内生效。
  void storage?.set(READ_STORAGE_KEY, readMarks).catch(() => {});
}

export function isTopicUnread(marks: Readonly<ReadMarks>, topic: ShuiyuanTopicSummary): boolean {
  const seen = marks[topic.id];
  return !seen || (topic.lastPostedAt ?? topic.createdAt) > seen;
}

export function openTopic(topicId: number, postNumber?: number): void {
  useShuiyuan.setState({ reading: { topicId, postNumber: postNumber ?? null }, trail: [] });
}

export function followTopicLink(
  from: Reading,
  topicId: number,
  postNumber: number | undefined,
): void {
  useShuiyuan.setState(({ trail }) => ({
    reading: { topicId, postNumber: postNumber ?? null },
    trail: [...trail, from],
  }));
}

export function leaveTopic(): void {
  useShuiyuan.setState(({ trail }) => ({
    reading: trail.at(-1) ?? null,
    trail: trail.slice(0, -1),
  }));
}

export function draftOf(topicId: number): Draft {
  return useShuiyuan.getState().drafts[topicId] ?? { text: '', target: null };
}

export function draftVersionOf(topicId: number): number {
  return useShuiyuan.getState().draftVersions[topicId] ?? 0;
}

export function saveDraft(topicId: number, change: Partial<Draft>): void {
  const state = useShuiyuan.getState();
  const next = { ...(state.drafts[topicId] ?? { text: '', target: null }), ...change };
  const drafts: Record<number, Draft> = { ...state.drafts };
  if (next.text || next.target) drafts[topicId] = next;
  else delete drafts[topicId];
  const draftVersions: Record<number, number> = {
    ...state.draftVersions,
    [topicId]: (state.draftVersions[topicId] ?? 0) + 1,
  };
  useShuiyuan.setState({ drafts, draftVersions });
}

export function rememberUpload(shortUrl: string, url: string, epoch?: number): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  useShuiyuan.setState((state) => ({ uploads: { ...state.uploads, [shortUrl]: url } }));
}

export function addPendingUpload(topicId: number, key: string, epoch?: number): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  useShuiyuan.setState((state) => {
    const current = state.pendingUploads[topicId] ?? [];
    if (current.includes(key)) return state;
    return {
      pendingUploads: {
        ...state.pendingUploads,
        [topicId]: [...current, key],
      },
    };
  });
}

export function removePendingUpload(topicId: number, key: string, epoch?: number): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  useShuiyuan.setState((state) => {
    const current = state.pendingUploads[topicId];
    if (!current) return state;
    const next = current.filter((item) => item !== key);
    if (next.length === current.length) return state;
    const pendingUploads = { ...state.pendingUploads };
    if (next.length > 0) pendingUploads[topicId] = next;
    else delete pendingUploads[topicId];
    return { pendingUploads };
  });
}

export function hasPendingUploads(topicId: number): boolean {
  return (useShuiyuan.getState().pendingUploads[topicId]?.length ?? 0) > 0;
}

export function beginReplySubmit(topicId: number, epoch?: number): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  useShuiyuan.setState((state) => ({
    submittingReplies: {
      ...state.submittingReplies,
      [topicId]: (state.submittingReplies[topicId] ?? 0) + 1,
    },
  }));
}

export function endReplySubmit(topicId: number, epoch?: number): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  useShuiyuan.setState((state) => {
    const count = state.submittingReplies[topicId] ?? 0;
    if (count <= 0) return state;
    const submittingReplies = { ...state.submittingReplies };
    if (count > 1) submittingReplies[topicId] = count - 1;
    else delete submittingReplies[topicId];
    return { submittingReplies };
  });
}

export function isReplySubmitting(topicId: number): boolean {
  return (useShuiyuan.getState().submittingReplies[topicId] ?? 0) > 0;
}

export function replaceDraftPlaceholder(
  topicId: number,
  placeholder: string,
  replacement: string,
  epoch?: number,
): void {
  if (epoch !== undefined && !isCurrentSession(epoch)) return;
  const current = draftOf(topicId);
  if (current.text.includes(placeholder)) {
    saveDraft(topicId, { text: current.text.replace(placeholder, () => replacement) });
  }
}
