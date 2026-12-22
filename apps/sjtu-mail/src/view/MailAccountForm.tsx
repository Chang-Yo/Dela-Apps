import { useState } from 'react';
import { Button } from '@kynthos/ui/Button';
import type { MailConfigureInput } from '../contract';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { Input } from '@kynthos/ui/Input';
import { Collapsible, CollapsibleContent } from '@kynthos/ui/Collapsible';
import { ErrorText } from '@kynthos/ui/ErrorText';
import { mailPresets } from './presets';

const OTHER = '其他邮箱';
const modes = [...mailPresets.map((preset) => preset.label), OTHER];

export function MailAccountForm({
  error,
  onSubmit,
  busy,
}: {
  error: string | null;
  onSubmit: (input: MailConfigureInput) => void;
  busy: boolean;
}) {
  const [mode, setMode] = useState(modes[0]!);
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('465');
  const [addressError, setAddressError] = useState<string | null>(null);
  const preset = mailPresets.find((candidate) => candidate.label === mode);
  const label = 'text-xs font-medium text-ink-3';
  const shownError = addressError ?? error;

  const submit = () => {
    if (busy) return;
    if (!password || !address.trim()) {
      setAddressError('请输入邮箱地址和密码');
      return;
    }
    const trimmed = address.trim();
    if (preset && !trimmed.toLowerCase().endsWith(`@${preset.domain}`)) {
      setAddressError(`${preset.label}地址需以 @${preset.domain} 结尾，或改选${OTHER}`);
      return;
    }
    setAddressError(null);
    onSubmit({
      address: trimmed,
      password,
      server: preset?.server ?? {
        imapHost: imapHost.trim(),
        imapPort: Number(imapPort),
        smtpHost: smtpHost.trim(),
        smtpPort: Number(smtpPort),
      },
    });
  };
  return (
    <div
      role="form"
      aria-label="连接邮箱"
      className="grid gap-4"
      onKeyDown={(event) => {
        if (
          event.key === 'Enter' &&
          !event.nativeEvent.isComposing &&
          event.target instanceof HTMLInputElement
        ) {
          event.preventDefault();
          submit();
        }
      }}
    >
      {mailPresets.length > 0 && (
        <SegmentedControl
          className="w-full"
          onValueChange={setMode}
          aria-label="邮箱类型"
          options={modes.map((value) => ({ value, label: value }))}
          value={mode}
        />
      )}
      <label className="grid gap-2">
        <span className={label}>邮箱地址</span>
        <Input
          autoComplete="off"
          onChange={(event) => setAddress(event.target.value)}
          placeholder={preset ? `name@${preset.domain}` : 'name@example.com'}
          required
          type="email"
          value={address}
        />
      </label>
      <div>
        <label className="grid gap-2">
          <span className={label}>密码</span>
          <Input
            autoComplete="current-password"
            onChange={(event) => setPassword(event.target.value)}
            placeholder={preset?.passwordHint ?? '邮箱密码或授权码'}
            required
            type="password"
            value={password}
          />
        </label>
        <Collapsible open={!preset}>
          <CollapsibleContent className="grid gap-4 pt-4">
            <ServerRow
              host={imapHost}
              label={label}
              name="IMAP 服务器"
              onHost={setImapHost}
              onPort={setImapPort}
              placeholder="imap.example.com"
              port={imapPort}
            />
            <ServerRow
              host={smtpHost}
              label={label}
              name="SMTP 服务器"
              onHost={setSmtpHost}
              onPort={setSmtpPort}
              placeholder="smtp.example.com"
              port={smtpPort}
            />
            <p className="text-xs leading-relaxed text-ink-3">
              收发信均使用 SSL/TLS。请核对服务器地址，登录时密码会发送给填写的服务器。
            </p>
          </CollapsibleContent>
        </Collapsible>
      </div>
      {shownError && <ErrorText size="sm">{shownError}</ErrorText>}
      <Button type="button" disabled={busy} onClick={submit}>
        {busy ? '正在验证…' : '连接并同步'}
      </Button>
    </div>
  );
}

function ServerRow({
  host,
  label,
  name,
  onHost,
  onPort,
  placeholder,
  port,
}: {
  host: string;
  label: string;
  name: string;
  onHost: (value: string) => void;
  onPort: (value: string) => void;
  placeholder: string;
  port: string;
}) {
  return (
    <div className="grid gap-2">
      <span className={label}>{name}</span>
      <div className="flex gap-2">
        <Input
          aria-label={`${name}地址`}
          autoComplete="off"
          className="min-w-0 flex-1"
          onChange={(event) => onHost(event.target.value)}
          placeholder={placeholder}
          required
          value={host}
        />
        <Input
          aria-label={`${name}端口`}
          className="w-20"
          inputMode="numeric"
          max={65535}
          min={1}
          onChange={(event) => onPort(event.target.value)}
          required
          type="number"
          value={port}
        />
      </div>
    </div>
  );
}
