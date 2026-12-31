import { dialogs } from '../components/common/dialogs';
import { platform } from '../platform/adapter';
import type {
  StructureInstance, StructurePreview,
  AlarmEvent,
  AlarmHistory,
  GroupReport,
  RecipeAction, RecipeRun,
  AutomationScript, AutomationStatus, ScriptRecord,
  AlarmRule,
  AuditLogRecord,
  DeviceConfig, DriverSpec,
  DeviceStatus, ConnectionEvent, OfflinePolicy,
  HealthStatus,
  HistoryPoint, HistoryCursor, HistoryFilter, HistoryUsage,
  TrendReport,
  TrendRequest,
  Project,
  Screen,
  TagDefinition,
  TagValue,
  TagPoint,
  TagWithSnapshot,
} from '../types/scada';

export interface ArchiveStatus {
  backend: string;
  durable: boolean;
  pendingPoints: number;
  pendingBatches: number;
  lastSeq: number;
  attempts: number;
  lastSuccessMs: number | null;
  retryAtMs: number;
  lastError: string | null;
  bufferError: string | null;
  diskTotalBytes: number | null;
  diskAvailableBytes: number | null;
  diskWarningPercent: number;
  diskWarning: boolean;
  diskError: string | null;
  lastCleanupMs: number | null;
  cleanedPoints: number;
  cleanupError: string | null;
}

export const permissionLabels = {
  acknowledge: '确认报警', write: '写入变量', recipe: '下发配方', lifecycle: '启停及重载工程',
  export: '导出工程包', screens: '编辑及删除画面', alarmRules: '维护报警规则及抑制报警',
};
export type Permission = keyof typeof permissionLabels;
export type NodeAccess = 'hidden' | 'view' | 'operate';
export interface ScreenGrant { defaultAccess: NodeAccess; nodes: Record<string,NodeAccess> }
export type ScreenAccess = Record<string,Record<string,ScreenGrant>>;
export interface WidgetSource { screenId: string; nodeId: string; panel?:string }
export function restrictedScreens(project = connection.projectId) {
  return !!project && !!connection.user?.restrictedProjects?.includes(project);
}
function sourceQuery(source?: WidgetSource) {
  return source ? '?' + new URLSearchParams({screenId:source.screenId,nodeId:source.nodeId}) : '';
}
export interface CustomRole { screenAccess?: ScreenAccess; name: string; description: string; permissions: Permission[] }
export function hasPermission(key: Permission) {
  return connection.user?.permissions.includes(key) ?? false;
}
export interface SessionUser {
  restrictedProjects: string[];
  displayName: string;
  department: string;
  customRoles: string[];
  permissions: Permission[];
  hasPassword: boolean;
  name: string;
  role: 'viewer' | 'operator' | 'admin';
  projects: string[] | null;
  writeTags: string[] | null;
  projectWrites: Record<string, string[]> | null;
  enabled: boolean;
  managed: boolean;
}

export interface Policy {
  displayName: string; department: string; customRoles: string[];
  role: SessionUser['role'];
  enabled: boolean;
  allProjects: boolean;
  projects: string[];
  allWrites: boolean;
  projectWrites: Record<string, string[]>;
}
export function canManageUsers(user = connection.user) {
  return user?.role === 'admin' && user.projects === null && user.writeTags === null && user.projectWrites === null;
}
export function canWrite(tag: string) {
  const {user, projectId} = connection;
  return !!user && !!projectId && hasPermission('write')
    && (!user.projects || user.projects.includes(projectId))
    && (!user.writeTags || user.writeTags.includes(tag))
    && (!user.projectWrites || !!user.projectWrites[projectId]?.includes(tag));
}
type ApiInit = RequestInit & { confirmation?: true | string };
type UserResult = { user: SessionUser | null; token: string | null };

// Only expiring password sessions survive a reload in this tab. Never persist personal tokens.
const sessionKey = 'scada.passwordSession.v1';
export function forgetSession() {
  try { sessionStorage.removeItem(sessionKey); } catch { /* private browsing */ }
}
export function rememberSession(token: string, seconds: number) {
  try { sessionStorage.setItem(sessionKey, JSON.stringify({
    server: platform.getApiBaseUrl(), token, until: Date.now() + seconds * 1000,
  })); } catch { /* in-memory login still works */ }
}
export function savedSession(): string | undefined {
  try {
    const entry = JSON.parse(sessionStorage.getItem(sessionKey) || 'null');
    if (entry?.server === platform.getApiBaseUrl() && entry.until > Date.now() && typeof entry.token === 'string') return entry.token;
  } catch { /* ignore invalid storage */ }
  forgetSession();
}
export function automaticLogin(enabled?: boolean) {
  try {
    if (enabled !== undefined) sessionStorage.setItem('scada.autoLogin', String(enabled));
    return sessionStorage.getItem('scada.autoLogin') !== 'false';
  } catch { return true; }
}
export async function signOut() {
  if (platform.isDesktop) automaticLogin(false);
  forgetSession();
  try { await request<void>('/api/session/logout', {method: 'POST', signal: AbortSignal.timeout(5000)}); }
  catch { /* clear this client even when offline */ }
  finally { location.reload(); }
}
export function passwordTransport() {
  const server = new URL(platform.getApiBaseUrl() || window.location.origin);
  return server.protocol === 'https:' || ['localhost','127.0.0.1','[::1]'].includes(server.hostname);
}
export const insecureMessage = '远程服务请使用 HTTPS 连接后再设置或输入密码';

export const connection = {
  token: '', server: '', projectId: null as string | null, user: null as SessionUser | null,
  authenticate(token: string) {
    this.server = platform.getApiBaseUrl();
    this.token = token;
  },
  credential() {
    if (platform.getApiBaseUrl() !== this.server) throw new Error('服务地址已更改，请重新登录');
    return this.token;
  },
};

export class ScreenConflictError extends Error {
  constructor(public readonly screenId:string, message:string) {
    super(message);
    this.name='ScreenConflictError';
  }
}

async function fetchApi(path: string, init?: ApiInit): Promise<Response> {
  const url = new URL(platform.getApiBaseUrl() + path, window.location.href);
  const scoped = !/^\/api\/(projects|health|session|security)(\/|$)/.test(path);
  if (scoped && !url.searchParams.has('projectId')) {
    if (!connection.projectId) throw new Error('请先打开工程');
    url.searchParams.set('projectId', connection.projectId);
  }
  const {confirmation, ...options} = init ?? {};
  const credential = connection.credential();
  const send = (key?: string) => fetch(url, {
    ...options, redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential,
      ...(options.headers ?? {}), ...(key ? { 'X-Scada-Confirm': key } : {}) },
  });
  let res = await send();
  if (res.status === 428) {
    const challenge = await res.json() as {confirmation?: string};
    if (!challenge.confirmation) throw new Error('缺少确认凭据');
    // A dedicated dialog may already have shown the exact operation and value.
    if (confirmation !== true && !await dialogs.decide(confirmation || '确认执行操作？\n' + decodeURIComponent(url.pathname))) {
      throw new Error('操作已取消');
    }
    if (credential !== connection.credential()) throw new Error('账号已切换，请重新操作');
    res = await send(challenge.confirmation);
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?:string };
      code=body.code;
      if (body.error) msg = body.error;
    } catch {
      // ignore json parse failure
    }
    if (res.status === 401) window.dispatchEvent(new Event('scada:unauthorized'));
    if (res.status === 403) window.dispatchEvent(new CustomEvent('scada:denied', { detail: msg }));
    if (res.status===409 && code==='screen_version_conflict') {
      throw new ScreenConflictError(decodeURIComponent(url.pathname.split('/').at(-1)!),msg);
    }
    throw new Error(msg);
  }
  return res;
}

async function request<T>(path: string, init?: ApiInit): Promise<T> {
  const res = await fetchApi(path, init);
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

export interface CalculationPreview extends TagPoint, TagDependencies {
  message: string | null;
}

export interface TagDependencies {
  inputs: string[];
  order: string[];
  affected: string[];
}

export interface Inspection {
  refs:TagReference[]; affected:string[]; revision:string; problem?:string;
  conflicts:{id:string;other:string;reason:string;writable:boolean}[];
}
export interface TagReference {
  tagId: string;
  location: string;
  write: boolean;
  script: boolean;
}

export interface ProjectReport {
  revision: string;
  screens: number;
  devices: number;
  tags: number;
  rules: number;
  errors: number;
  warnings: number;
  issues: { level: 'warning' | 'error'; location: string; message: string }[];
}
export interface ProjectVersion {
  releaseNo: number | null;
  revision: string | null;
  id: string;
  kind: 'manual' | 'release' | 'auto' | 'restore';
  author: string;
  note: string;
  createdAt: string;
}
export interface ProjectPreview {
  name: string;
  group: string;
  report: ProjectReport;
}
export interface ProjectPackage {
  project: Project;
  screens: Screen[];
  devices: DeviceConfig[];
  tags: TagDefinition[];
  alarmRules: AlarmRule[];
}

export const scadaApi = {
  packageFile: (id: string, version?: string) =>
    fetchApi('/api/projects/' + id + (version ? '/versions/' + version : '/package')),
  previewImport: (raw: string) =>
    request<ProjectPreview>('/api/projects/import', {
      method: 'POST', body: '{"preview":true,"package":' + raw + '}',
    }),
  importProject: (raw: string, name: string) =>
    request<Project>('/api/projects/import', {
      method: 'POST', body: '{"preview":false,"name":' + JSON.stringify(name) + ',"package":' + raw + '}',
    }),
  validateProject: (id: string, screen?: Screen) =>
    request<ProjectReport>('/api/projects/' + id + '/validate', {
      method: 'POST', body: JSON.stringify({ screen }),
    }),
  versions: (id: string) => request<{ versions: ProjectVersion[]; revision: string; running: boolean }>(
    '/api/projects/' + id + '/versions?overview=true'),
  saveVersion: (id: string, note: string, kind: 'manual' | 'release', check?: ProjectReport) =>
    request<ProjectVersion>('/api/projects/' + id + '/versions', {
      method: 'POST', body: JSON.stringify({ note, kind, expectedRevision: check?.revision }),
      confirmation: check ? '确认发布「' + note + '」？\n' + check.screens + ' 个画面 · ' + check.devices + ' 台设备 · ' +
        check.tags + ' 个测点 · ' + check.rules + ' 条报警规则\n校验警告 ' + check.warnings + ' 条。发布将保存此配置，不改变采集状态。' : undefined,
    }),
  restoreVersion: (project: Project, version: ProjectVersion, revision: string) =>
    request<Project>('/api/projects/' + project.id + '/versions/' + version.id + '/restore?expectedRevision=' + encodeURIComponent(revision), {
      method: 'POST', confirmation: '确认将「' + project.name + '」回滚到「' + version.note +
        '」？将替换当前组态并保留回滚前备份。工程保持停止，历史保留策略随版本恢复，内部和共享变量的保持值将清除。',
    }),
  archiveStatus: (projectId: string) =>
    request<ArchiveStatus>('/api/archive/status?projectId=' + encodeURIComponent(projectId)),
  retryArchive: (projectId: string) =>
    request<void>('/api/archive/retry?projectId=' + encodeURIComponent(projectId), { method: 'POST' }),
  roles: () => request<CustomRole[]>('/api/security/roles'),
  saveRole: (role: CustomRole, create: boolean) => request('/api/security/roles' + (create ? '' : '/' + encodeURIComponent(role.name)), {
    method: create ? 'POST' : 'PUT', body: JSON.stringify(role),
    confirmation: '确认保存角色「' + role.name + '」？修改将立即影响全部关联用户，并使其密码会话失效。',
  }),
  removeRole: (name: string) => request('/api/security/roles/' + encodeURIComponent(name), {
    method:'DELETE', confirmation: '确认删除角色「' + name + '」？',
  }),
  updatePassword: (name: string, password: string, currentPassword?: string) => {
    if (!passwordTransport()) throw new Error(insecureMessage);
    return request<UserResult>(currentPassword === undefined ? '/api/security/users/' + encodeURIComponent(name) + '/password' : '/api/session/change-password', {
      method:'POST', body: JSON.stringify({password,currentPassword}),
      confirmation:'确认重置「' + name + '」的密码？已有令牌和密码会话都将失效。',
    });
  },
  revokeUser: (name: string) => request<UserResult>('/api/security/users/' + encodeURIComponent(name) + '/revoke', {
    method:'POST', confirmation:'确认强制「' + name + '」下线？同时撤销个人令牌，仅令牌账号需要重新签发令牌。',
  }),
  users: () => request<SessionUser[]>('/api/security/users'),
  saveUser: (name: string, policy: Policy, create: boolean, confirmation: string, password?: string) =>
    password && !passwordTransport() ? Promise.reject(new Error(insecureMessage)) : request<UserResult>('/api/security/users' + (create ? '' : '/' + encodeURIComponent(name)), {
      method: create ? 'POST' : 'PUT', body: JSON.stringify(create ? {name, policy, password} : policy), confirmation,
    }),
  rotateUser: (name: string) => request<UserResult>('/api/security/users/' + encodeURIComponent(name) + '/rotate',
    {method:'POST', confirmation:'确认重置「' + name + '」的令牌？旧令牌及实时连接将失效。'}),
  deleteUser: (name: string) => request<UserResult>('/api/security/users/' + encodeURIComponent(name),
    {method:'DELETE', confirmation:'确认删除账号「' + name + '」？该账号将失去访问权限，已有审计记录会保留。'}),
  auditPage: (system: boolean, params: URLSearchParams, signal: AbortSignal) =>
    request<AuditLogRecord[]>((system ? '/api/security/audits?' : '/api/audits?') + params, {signal}),
  exportAudit: (system: boolean, params: URLSearchParams, signal: AbortSignal) =>
    fetchApi((system ? '/api/security/audits/export?' : '/api/audits/export?') + params, {signal}),
  session: () => request<SessionUser>('/api/session'),
  passwordLogin: async (username: string, password: string) => {
    if (!passwordTransport()) throw new Error(insecureMessage);
    return request<{token: string; expiresIn: number}>('/api/session/login', {
      method: 'POST', body: JSON.stringify({username,password}),
    });
  },
  lifecycle: (id: string, action: 'start' | 'stop' | 'reload') =>
    request<Project>('/api/projects/' + encodeURIComponent(id) + '/' + action, { method: 'POST', confirmation:true }),
  health: () => request<HealthStatus>('/api/health'),

  // 工程管理 API
  listProjects: () => request<Project[]>('/api/projects'),
  createProject: (payload: {
    name: string;
    groupName?: string;
    description?: string;
  }) =>
    request<Project>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateProject: (
    id: string,
    payload: {
      name: string;
      groupName?: string;
      description?: string;
      status?: string;
      settings?: Project['settings'];
      i18n?: Project['i18n'];
    }
  ) =>
    request<Project>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PUT',
      confirmation: payload.settings?.scripts?.some(s => s.enabled)
        ? '保存后将按配置自动执行脚本。请确认触发条件和写入权限。\n' +
          payload.settings.scripts.filter(s => s.enabled).map(s => s.name + '　可写 ' + (s.writeTags?.join('、') || '无')).join('\n')
        : undefined,
      body: JSON.stringify(payload),
    }),
  deleteProject: (id: string) =>
    request<void>(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE', confirmation:true }),

  // 互联设备与点表 API
  opcua: async <T=unknown>(operation:string, body:unknown, signal?:AbortSignal) => {
    const server = new URL(platform.getApiBaseUrl() || window.location.origin);
    if(operation==='credentials' && server.protocol!=='https:' && !['localhost','127.0.0.1','[::1]'].includes(server.hostname)){
      throw new Error('保存 OPC UA 密码请使用本机服务或 HTTPS 连接');
    }
    return request<T>('/api/opcua/'+operation,{method:'POST',body:JSON.stringify(body),signal});
  },
  listDrivers: (signal:AbortSignal) => request<DriverSpec[]>('/api/drivers',{signal}),
  serialPorts: (signal:AbortSignal) => request<string[]>('/api/serial-ports',{signal}),
  listDevices: (projectId?: string) =>
    request<DeviceConfig[]>(
      projectId
        ? `/api/devices?projectId=${encodeURIComponent(projectId)}`
        : '/api/devices'
    ),
  deviceDiagnostics: (id: string, projectId: string) =>
    request<DeviceStatus>('/api/devices/' + encodeURIComponent(id) + '/diagnostics?projectId=' + encodeURIComponent(projectId)),
  deviceOverview: (projectId: string) =>
    request<DeviceStatus[]>('/api/device-diagnostics?projectId=' + encodeURIComponent(projectId)),
  connectionEvents: (projectId: string, deviceId: string, start: string, end: string, before?: number) => {
    const query = new URLSearchParams({ projectId });
    if (deviceId) query.set('deviceId',deviceId);
    if (start) query.set('start',new Date(start).toISOString());
    if (end) query.set('end',new Date(end).toISOString());
    if (before) query.set('beforeId', String(before));
    return request<ConnectionEvent[]>('/api/device-events?' + query);
  },
  setOfflinePolicy: (projectId: string, id: string, policy: OfflinePolicy) =>
    request<DeviceConfig>('/api/devices/' + encodeURIComponent(id) + '/offline-alarm?projectId=' + encodeURIComponent(projectId),
      { method: 'PUT', confirmation: true, body: JSON.stringify(policy) }),
  saveDevice: (device: DeviceConfig) =>
    request<DeviceConfig>('/api/devices', {
      method: 'POST',
      body: JSON.stringify(device),
    }),
  deleteDevice: (deviceId: string) =>
    request<void>(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE', confirmation:true,
    }),
  listTags: (projectId?: string) => request<TagWithSnapshot[]>('/api/tags' + (projectId ? '?projectId=' + encodeURIComponent(projectId) : '')),
  saveTag: (tag: TagDefinition) =>
    request<TagDefinition>('/api/tags', {
      method: 'POST',
      body: JSON.stringify(tag),
    }),
  tagDependencies: (id: string) =>
    request<TagDependencies>('/api/tags/' + encodeURIComponent(id) + '/dependencies'),
  tagReferences: (id: string) =>
    request<TagReference[]>('/api/tags/' + encodeURIComponent(id) + '/references'),
  previewProcessing:(tag:TagDefinition,values:(number|null)[],intervalMs:number)=>
    request<import('../types/scada').ProcessingRow[]>('/api/processing/preview',{method:'POST',body:JSON.stringify({tag,values,intervalMs})}),
  previewCalculation: (id: string, tags: TagDefinition[], removed: string[]) =>
    request<CalculationPreview>('/api/calculations/preview', {method:'POST', body: JSON.stringify({id, tags, removed})}),
  previewStructure: (instance: StructureInstance, sync: boolean) =>
    request<StructurePreview>('/api/structures/preview', { method: 'POST', body: JSON.stringify({instance, sync}) }),
  applyStructure: (instance: StructureInstance, sync: boolean, revision: string, selected: string[]) =>
    request<StructurePreview>('/api/structures/apply', {
      method: 'POST', confirmation: true, body: JSON.stringify({instance, sync, revision, selected}),
    }),
  inspectTags:(tags:TagDefinition[],removed:string[],ids:string[]=[],deleting=false)=>
    request<Inspection>('/api/tags/inspect',{method:'POST',body:JSON.stringify({tags,removed,ids,deleting})}),
  renameTag:(old:string,next:string,revision:string)=>
    request('/api/tags/rename',{method:'POST',confirmation:true,body:JSON.stringify({old,new:next,revision})}),
  changeGroup:(device:string,old:string,next:string,members:string[])=>
    request('/api/tags/group',{method:'POST',confirmation:true,body:JSON.stringify({device,old,new:next,members})}),
  saveTagsBatch: (tags: TagDefinition[], removed: string[] = [],revision?:string) =>
    request<TagDefinition[]>('/api/tags/batch', {
      method: 'PUT', confirmation:true,
      body: JSON.stringify({ tags, removed, revision }),
    }),
  deleteTag: (tagId: string, projectId: string) =>
    request<void>(`/api/tags/${encodeURIComponent(tagId)}?projectId=${encodeURIComponent(projectId)}`, { method: 'DELETE', confirmation:true }),
  tagSnapshot: (id:string,signal:AbortSignal)=>request<TagPoint|null>('/api/tags/'+encodeURIComponent(id)+'/snapshot',{signal,cache:'no-store'}),
  sampleOnce: (id:string)=>request<TagPoint>('/api/tags/'+encodeURIComponent(id)+'/sample',{method:'POST'}),
  writeTag: (tagId: string, value: TagValue, operator = 'operator', confirmed = false, source?: WidgetSource) => {
    if (!canWrite(tagId)) return Promise.reject(new Error('没有该变量的写入权限'));
    return request<{ tagId: string; accepted: boolean; value: TagValue; ts: string; elapsedMs:number; feedback?:TagPoint|null }>(
      `/api/tags/${encodeURIComponent(tagId)}/write` + sourceQuery(source),
      {
        method: 'POST',
        body: JSON.stringify(source?.panel ? { command:value, panel:source.panel } : { value, operator }),
        confirmation: confirmed || '确认写入变量？\n' + tagId + ' → ' + JSON.stringify(value) + '\n工程 ' + connection.projectId,
      }
    );
  },
  queryTrends: (params: TrendRequest, signal: AbortSignal) =>
    request<TrendReport>('/api/history/query', { method: 'POST', body: JSON.stringify(params), signal }),
  historyUsage: (signal: AbortSignal) => request<HistoryUsage[]>('/api/archive/usage', { signal }),
  historyDetails: (params: HistoryFilter, cursor: HistoryCursor | null, signal: AbortSignal) =>
    request<{rows: TagPoint[]; next: HistoryCursor | null}>('/api/history/details', {
      method:'POST', body: JSON.stringify({...params, cursor}), signal
    }),
  backfillHistory: (points: TagPoint[], reason: string) =>
    request<{ inserted: number }>('/api/history/backfill', { method:'POST', body: JSON.stringify({points,reason}),
      confirmation:'确认补录 ' + points.length + ' 条历史数据？\n原因 · ' + reason + '\n已存在的时间点会导致整批取消。' }),
  exportHistory: (params: TrendRequest | HistoryFilter, signal: AbortSignal) =>
    fetchApi('/api/history/export', { method: 'POST', body: JSON.stringify(params), signal }),
  queryHistory: (tagId: string, minutes = 15, limit = 240) =>
    request<HistoryPoint[]>(
      `/api/tags/${encodeURIComponent(tagId)}/history?minutes=${minutes}&limit=${limit}`
    ),

  // 画面管理 API
  listScreens: (projectId?: string) =>
    request<Screen[]>(
      projectId
        ? `/api/screens?projectId=${encodeURIComponent(projectId)}`
        : '/api/screens'
    ),
  getScreen: (id: string) => request<Screen>(`/api/screens/${encodeURIComponent(id)}`),
  createScreen: (payload: {
    projectId: string;
    name: string;
    folder?: string;
    width?: number;
    height?: number;
    background?: string;
    content?: Screen['content'];
  }) =>
    request<Screen>('/api/screens', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateScreen: (screen: Screen) =>
    request<Screen>(`/api/screens/${encodeURIComponent(screen.id)}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: screen.name,
        expectedUpdatedAt: screen.updatedAt,
        folder: screen.folder,
        width: screen.width,
        height: screen.height,
        background: screen.background,
        schemaVersion: screen.schemaVersion,
        content: screen.content,
      }),
    }),
  deleteScreen: (id: string) =>
    request<void>(`/api/screens/${encodeURIComponent(id)}`, { method: 'DELETE', confirmation:true }),

  // 报警与审计 API
  recipePreview: (id: string) => request<RecipeRun>('/api/recipes/' + encodeURIComponent(id) + '/preview'),
  recipeRuns: () => request<{runs: RecipeRun[]; epoch: number}>('/api/recipes/runs'),
  runRecipe: (recipeId: string, versionId: string, epoch: number, action: RecipeAction, confirmation: string, sourceId?: string) =>
    request<RecipeRun>('/api/recipes/runs', {
      method: 'POST', confirmation,
      body: JSON.stringify({recipeId, versionId, epoch, action, sourceId, requestId: crypto.randomUUID()}),
    }),
  automationStatus: () => request<AutomationStatus>('/api/automation/status'),
  runScript: (script: AutomationScript, debug: boolean, sample?: unknown) =>
    request<ScriptRecord>('/api/automation/' + (debug ? 'debug' : 'run'), {
      method: 'POST', body: JSON.stringify({ ...script, sample }),
      confirmation: debug ? undefined : '确认在工程中实际执行「' + script.name + '」？\n可写变量　' + (script.writeTags?.join('、') || '无'),
    }),
  listAlarmRules: () => request<AlarmRule[]>('/api/alarm-rules'),
  saveAlarmRule: (rule: AlarmRule) =>
    request<AlarmRule>('/api/alarm-rules', {
      method: 'POST',
      body: JSON.stringify(rule),
    }),
  deleteAlarmRule: (ruleId: string) =>
    request<void>(`/api/alarm-rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE', confirmation:true,
    }),
  suppressRule: (id: string, durationSecs: number, reason: string) =>
    request<AlarmRule>('/api/alarm-rules/' + encodeURIComponent(id) + '/suppress', {
      method: 'POST', confirmation:true, body: JSON.stringify({ durationSecs, reason }),
    }),
  releaseRule: (id: string) =>
    request<AlarmRule>('/api/alarm-rules/' + encodeURIComponent(id) + '/release', { method: 'POST', confirmation:true }),
  groupSuppression: (groupId: string, hold?: {durationSecs:number; reason:string}) =>
    request('/api/alarm-groups/suppression',{method:'POST',confirmation:true,body:JSON.stringify({groupId,action:hold?'suppress':'release',...hold})}),
  groupReport: (hours:number, signal:AbortSignal)=>request<GroupReport>('/api/alarm-groups/analysis?hours='+hours,{signal}),
  storms: ()=>request<Record<string,string>>('/api/alarm-groups/storms'),
  alarmHistory: (params: URLSearchParams, signal: AbortSignal) =>
    request<AlarmHistory>('/api/alarms/history?' + params, { signal }),
  alarmTrace: (ruleId: string, eventId?: string) => {
    const params = new URLSearchParams({ ruleId, limit: '200' });
    if (eventId) params.set('eventId', eventId);
    return request<AuditLogRecord[]>('/api/audits?' + params);
  },
  listActiveAlarms: () => request<AlarmEvent[]>('/api/alarms/active'),
  listRecentAlarms: () => request<AlarmEvent[]>('/api/alarms/recent'),
  ackAlarm: (id: string, note?: string, source?: WidgetSource) =>
    request<AlarmEvent>(`/api/alarms/${encodeURIComponent(id)}/ack` + sourceQuery(source), {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),
  listAudits: (limit = 100) =>
    request<AuditLogRecord[]>(`/api/audits?limit=${limit}`),
};

/** Authorize and confirm the complete batch before dispatching any control request. */
export async function writeValues(items: [string, TagValue][], source: string) {
  if (!items.length) throw new Error('没有待写入的变量');
  const denied = items.find(([id]) => !canWrite(id));
  if (denied) throw new Error('没有变量 ' + denied[0] + ' 的写入权限，整批未下发');
  const project = connection.projectId;
  const credential = connection.credential();
  const summary = items.map(([id,value]) => id + ' → ' + JSON.stringify(value)).join('\n');
  if (!await dialogs.decide('确认批量写入 ' + items.length + ' 个变量？\n' + source + ' · 工程 ' + connection.projectId + '\n' + summary)) {
    throw new Error('操作已取消');
  }
  if (credential !== connection.credential() || project !== connection.projectId) throw new Error('账号或工程已切换，未下发');
  const results = await Promise.allSettled(items.map(([id,value]) => scadaApi.writeTag(id,value,source,true)));
  const failed = results.flatMap((result,i) => result.status === 'rejected' ? [items[i][0] + ' · ' + String(result.reason)] : []);
  if (failed.length) throw new Error('共 ' + items.length + ' 项，' + failed.length + ' 项未确认成功，请核对现场反馈。' + failed.join('，'));
}
