import { Card } from '@kynthos/ui/Card';
import { Heading } from '@kynthos/ui/Heading';
import type { ComponentType, ReactNode } from 'react';

export function ConnectCard({
  icon: Icon,
  title,
  description,
  className,
  children,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  description: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card asChild variant="surface" padding={6} className={className}>
      <section className="grid w-full max-w-120 justify-items-start gap-3">
        {Icon && (
          <span className="grid size-10 place-items-center rounded-card bg-fill" aria-hidden>
            <Icon className="size-5" />
          </span>
        )}
        <div className="grid gap-1">
          <Heading level={2} className="text-xl">
            {title}
          </Heading>
          <p className="text-sm leading-relaxed text-ink-3">{description}</p>
        </div>
        {children}
      </section>
    </Card>
  );
}
