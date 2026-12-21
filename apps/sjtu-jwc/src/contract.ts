import { z } from 'zod';
export const origin = 'https://jwc.sjtu.edu.cn';
export interface JwcSummary {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  url: string;
  readAt: string | null;
}
export interface JwcNotice {
  id: string;
  title: string;
  publishedAt: string;
  url: string;
  html: string;
  attachments: { id: string; name: string; url: string }[];
}

export const noticeId = z.string().regex(/^jwc:\d+$/);

export function link(value: string, base: string) {
  const url = URL.parse(value, base);
  if (
    !url ||
    url.username ||
    url.password ||
    url.port ||
    !['https:', 'http:'].includes(url.protocol)
  )
    return null;
  url.protocol = 'https:';
  return url;
}

export function filterNotices(items: readonly JwcSummary[], query: string) {
  const filter = query.trim().toLocaleLowerCase();
  return items.filter((entry) =>
    (entry.title + ' ' + entry.body).toLocaleLowerCase().includes(filter),
  );
}
