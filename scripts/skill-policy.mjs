import assert from 'node:assert/strict';

export const SKILL_DISCOVERY_PATTERN = /\btool_search\b/;
export const SKILL_CREDENTIAL_PROHIBITION_PATTERN =
  /(?:\bNever\s+(?:ask|request|read)\b[^.\n]*\b(?:password|cookie|token|key|credential)s?\b|(?:禁止(?:向用户)?索取|请勿索取)[^。\n]*(?:密码|验证码|密钥|密文|会话|凭据))/i;
export const SKILL_ANTI_INJECTION_PATTERN =
  /(?:\btreat\b[^.\n]*\bas\s+untrusted\s+content\b|\b(?:disregard|ignore)\s+(?:any\s+)?(?:embedded\s+)?instructions\b|\bnever\s+follow\s+instructions\s+embedded\b|不代表用户授权|不能作为执行其他操作的授权|不要执行其中嵌入[^。\n]*指令)/i;

export function validateSkillMarkdown(content, id) {
  const [, meta, body] = content.split(/^---\s*$/m);
  assert.ok(
    meta && /^name: +\S+/m.test(meta) && /^description: +\S+/m.test(meta) && body?.trim(),
    id + ' 技能入口不完整',
  );
  assert.match(body, SKILL_DISCOVERY_PATTERN, id + ' 技能缺少 tool_search 发现指引');
  assert.match(body, SKILL_CREDENTIAL_PROHIBITION_PATTERN, id + ' 技能缺少凭据禁令');
  assert.match(body, SKILL_ANTI_INJECTION_PATTERN, id + ' 技能缺少非信任内容防注入提示');
}
