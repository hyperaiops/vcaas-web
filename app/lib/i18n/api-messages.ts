// Server-side API error message registry (zh default locale).
//
// The client-facing catalog lives in `app/lib/i18n/messages.ts`; this module
// is the server-only counterpart for API/auth error payloads. Every key maps
// to the exact zh-CN text previously hard-coded at its call site — HTTP
// status, error.code and error.message stay byte-identical for backwards
// compatibility, while clients additionally receive the stable `messageKey`
// plus safe `args` so they can re-localize without parsing the message.
//
// Templates use `{name}` placeholders, the same convention as the UI catalog.

import "server-only";

export type ApiMessageArgs = Record<string, string | number>;

const API_MESSAGES = {
  // --- auth / access ---
  "auth.loginUnavailable": "登录服务暂时不可用，请稍后重试或联系管理员检查认证配置。",
  "auth.invalidOrigin": "请求来源不受信任，请从本站页面重新操作。",
  "auth.unauthenticated": "请先登录。",
  "auth.callbackFailed": "登录失败或已过期。",
  "auth.hintCookieMissing": "未找到登录凭据。请从网站首页重新登录，并始终使用配置的认证域名，不要混用其他域名或 IP 地址。",
  "auth.hintTransactionExpired": "本次登录已过期或回调链接已被使用，请从网站首页重新登录。",
  "auth.hintGeneric": "请重新登录。如仍然失败，请仅将下方错误编号提供给管理员，不要发送带授权码的完整地址。",
  "auth.hintStateMismatch": "登录状态不匹配。请关闭旧的登录标签页，在当前浏览器从网站首页重新发起一次登录。请勿重复使用或刷新旧的回调链接。",
  "auth.hintJwtSignature": "身份令牌签名校验失败。请联系管理员检查应用的 issuer、JWKS 公钥端点及 Logto 签名密钥配置，不要关闭签名校验。",
  "auth.hintTokenResponse": "身份提供方返回的令牌响应缺少有效的必填字段。请联系管理员检查 Logto 应用的 OIDC 授权码配置和令牌端点。",
  "auth.hintJwtAlgorithm": "身份令牌的签名算法与应用配置不一致。预期算法：{expectedAlgorithm}；实际算法：{receivedAlgorithm}。请让 AUTH_ID_TOKEN_SIGNING_ALG 与 Logto 签名密钥类型一致（EC 密钥为 ES384，RSA 密钥为 RS256），然后重新登录。系统未跳过签名校验。",

  // --- workspace lifecycle ---
  "workspace.invalidId": "工作区 ID 只能包含小写字母、数字和连字符。",
  "workspace.exists": "该 ID 的工作区已存在。",
  "workspace.rootPathInUse": "该目录已被其他工作区使用。",
  "workspace.idOrRootPathInUse": "该 ID 或目录的工作区已存在。",
  "workspace.idAllocationFailed": "无法分配工作区 ID。",
  "workspace.createDirFailed": "无法创建工作区目录。",
  "workspace.initFailed": "无法初始化工作区。",
  "workspace.notFound": "未找到该工作区。",
  "workspace.invalid": "无法检查工作区。",
  "workspace.agentShutdownFailed": "无法停止工作区智能助手，请稍后重试删除。",
  "workspace.deleteFailed": "无法删除工作区文件。",
  "workspace.limitReached": "最多只能创建 {max} 个项目，请先删除不再需要的项目。",

  // --- request validation ---
  "request.invalidJson": "请求正文必须是有效的 JSON。",
  "request.bodyNotObject": "请求正文必须是一个对象。",
  "request.nameRequired": "必须提供非空的 name 字段。",
  "request.workspaceIdRequired": "必须提供 workspaceId。",
  "request.contentsRequired": "请求正文必须包含字符串类型的 contents 字段。",
  "request.uploadUnreadable": "无法读取上传的文件。",
  "request.legacyChatDisabled": "请使用工作区智能助手的消息和事件接口。",

  // --- file writes ---
  "file.tooLarge": "文件内容超过 {maxBytes} 字节的大小限制。",
  "file.pathUnresolvable": "无法解析文件路径。",
  "file.workspaceTotalTooLarge": "上传后工作区总大小将超过 {maxTotalBytes} 字节的上限。",
  "file.workspaceFileCountLimit": "工作区文件数量已达到 {maxFiles} 的上限。",
  "file.workspaceSizeCheckFailed": "无法检查工作区大小。",
  "file.writeFailed": "无法写入文件。",

  // --- path safety ---
  "path.required": "必须提供文件路径。",
  "path.emptySegment": "路径片段不能为空，也不能是“.”或“..”。",
  "path.separatorInSegment": "路径片段不能包含路径分隔符。",
  "path.ignoredName": "不允许写入“{segment}”。",
  "path.outsideWorkspace": "该路径超出了工作区范围。",
  "path.uncheckable": "无法检查目标路径。",
  "path.symlink": "不允许写入符号链接。",
  "path.parentNotDirectory": "文件路径的父级必须是目录。",
  "path.isDirectory": "该路径是一个目录。",

  // --- tree building ---
  "tree.rootNotDirectory": "工作区根路径不是目录。",
  "tree.rootUncheckable": "无法检查工作区根目录。",
  "tree.depthLimit": "工作区目录层级超过 {maxDepth} 层的上限。",
  "tree.dirUnreadable": "无法读取工作区目录。",
  "tree.unsafeName": "工作区包含不安全的文件或目录名称。",
  "tree.entryUncheckable": "无法检查工作区文件或目录。",
  "tree.symlink": "工作区包含不支持的符号链接“{path}”。",
  "tree.unsupportedFileType": "工作区包含不支持的文件类型“{path}”。",
  "tree.fileTooLarge": "文件“{path}”超过单个文件的大小上限。",
  "tree.fileCountLimit": "工作区文件数量超过上限。",
  "tree.totalSizeLimit": "工作区总大小超过上限。",
  "tree.fileUnreadable": "无法读取工作区文件。",
  "tree.unsupportedEncoding": "文件树包含不支持的文件编码。",
  "tree.invalidRoot": "文件树的根目录无效。",
  "tree.invalidFileNode": "文件树包含无效的文件节点。",
  "tree.invalidBase64": "文件树包含无效的 base64 内容。",

  // --- snapshot ---
  "snapshot.lookupFailed": "无法检查工作区快照。",
  "snapshot.notAvailable": "当前工作区暂无可用快照。",
  "snapshot.tooLarge": "生成的快照超过大小上限。",
  "snapshot.generationFailed": "无法生成工作区快照。",
  "snapshot.workspaceChanged": "生成快照期间工作区多次发生变更，请重试。",
  "snapshot.generationInProgress": "当前正在生成另一个快照，请稍后重试。",

  // --- agent bridge ---
  "agent.invalidLease": "请提供有效的页面租约。",
  "agent.invalidTurn": "请提供有效的任务编号。",
  "agent.staleTurn": "页面版本已更新，请刷新后重试。",
  "agent.emptyPrompt": "请输入消息。",
  "agent.invalidSessionAction": "请刷新页面后重试。",
  "agent.startFailed": "无法启动工作区智能助手。",
  "agent.stopFailed": "无法停止工作区智能助手。",
  "agent.sendFailed": "无法发送消息给智能助手，请稍后重试。",
  "agent.cancelFailed": "无法确认停止请求，请稍后重试。",
  "agent.historyFailed": "无法读取编程助手会话。",
  "agent.sessionFailed": "无法切换编程助手会话。",
  "agent.quotaExceeded": "项目磁盘用量 {used} 已超过上限 {max}，请删除部分文件后再提问。",
} as const;

export type ApiMessageKey = keyof typeof API_MESSAGES;

// Render the default zh-CN text for a key. All placeholders must be filled by
// args — a missing arg or unknown key is a programming error, so it throws.
export function formatApiMessage(key: ApiMessageKey, args: ApiMessageArgs = {}): string {
  const template: string = API_MESSAGES[key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = args[name];
    if (value === undefined) throw new Error(`Missing arg "${name}" for message key "${key}"`);
    return String(value);
  });
}
