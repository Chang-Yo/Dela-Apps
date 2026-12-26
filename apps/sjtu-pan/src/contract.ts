export interface PanState {
  busy: boolean;
  message: string;
  result: PanResult | null;
}

export interface PanResult {
  uploaded: number;
  downloaded: number;
  imported: number;
  skipped: number;
  issues: string[];
  cancelled: boolean;
}

/** 上传范围的排除清单，默认路径用不到，挂在弹窗的信息图标里。 */
export const panExclusions =
  '跳过 .git、node_modules、构建缓存、.env、凭据文件、私钥和符号链接。不上传会话和 Delion 设置。';

export const panSecretWarning = '上传前请核对项目路径和内容。文件正文中的密码和密钥无法自动识别。';
