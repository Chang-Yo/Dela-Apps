import type { LucideIcon } from 'lucide-react';
import type * as React from 'react';
import { Card } from '@kynthos/ui/Card';
import { twMerge as cn } from 'tailwind-merge';
import { Skeleton } from '@kynthos/ui/Skeleton';

export function FeedColumn({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-4 px-4 pb-10 pt-4 @max-[48rem]:px-3">
      {children}
    </div>
  );
}

export function FeedCard({
  className,
  label,
  leading,
  children,
  onClick,
}: {
  className?: string;
  label: string;
  leading: React.ReactNode;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <Card
      variant="surface"
      padding={5}
      isInteractive
      label={label}
      contentClassName="flex items-start gap-3.5"
      className={cn('w-full shadow-hairline hover:bg-hover @max-[48rem]:p-4', className)}
      onClick={onClick}
    >
      {leading}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</div>
    </Card>
  );
}

export function FeedIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 grid size-10 shrink-0 place-items-center rounded-full bg-inset text-ink-3 @max-[48rem]:size-8"
    >
      <Icon className="size-4" strokeWidth={1.8} />
    </span>
  );
}

export function FeedCardSkeleton() {
  return (
    <Card aria-hidden="true" className="p-5 @max-[48rem]:p-4" variant="surface">
      <div className="flex items-start gap-3.5">
        <Skeleton className="mt-0.5 size-10 shrink-0 rounded-full @max-[48rem]:size-8" />
        <div className="flex min-w-0 flex-1 flex-col gap-3 py-0.5">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
    </Card>
  );
}
