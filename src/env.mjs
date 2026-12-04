// 路径集中解析：所有目录/文件位置只在这里定义，其余模块统一从这里导入。
// 默认值遵循 DSH 的用户目录约定；部署到别的机器或做测试时用环境变量覆盖即可。
import os from 'node:os';
import path from 'node:path';

export const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const DATA_DIR = process.env.DSH_MY_MEMORY_DATA || path.join(DSH_HOME, 'my-memory');
export const CACHE_DIR = process.env.DSH_CACHE_DIR || path.join(DSH_HOME, 'cache');
export const CREDENTIALS_FILE = process.env.DSH_CREDENTIALS_FILE || path.join(DSH_HOME, '.credentials.yaml');
export const SESSIONS_ROOT = process.env.DSH_SESSION_ROOT || path.join(DSH_HOME, 'sessions');
export const GROUP_STYLE_FILE = process.env.DSH_GROUP_STYLE_FILE || path.join(DSH_HOME, 'workspace', 'qq-bridge', 'qq-bridge-main', 'state', 'group-style.json');
export const RECALL_CHAT_SCRIPT = process.env.RECALL_CHAT_SCRIPT || path.join(DSH_HOME, 'workspace', 'tools', 'recall-chat.mjs');
