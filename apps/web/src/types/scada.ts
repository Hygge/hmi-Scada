export type TagDataType = 'int16' | 'uint16' | 'int32' | 'uint32' | 'int64' | 'uint64' | 'float32' | 'float64' | 'float' | 'int' | 'bool' | 'string' | 'datetime' | 'struct';
export type TagScope = 'calculated' | 'external' | 'internal' | 'shared' | 'system';
export type AcquisitionMode = 'service' | 'on_demand' | 'cov' | 'manual' | 'periodic' | 'conditional' | 'subscription';
export type ByteOrder = 'device' | 'ABCD' | 'CDAB' | 'BADC' | 'DCBA';

export interface StructureInstance {
  typeId: string;
  name: string;
  deviceId: string | null;
  base: string;
  interval: number;
  writable: boolean;
}

export type AlarmTemplate = Omit<AlarmRule, 'projectId' | 'tagId' | 'suppression'>;
export type ArchiveTemplate = { triggerMode:'cycle'|'cov' } & Required<Pick<HistoryGroup, 'archiveIntervalMs' | 'archiveDeadband' | 'retentionDays' | 'enabled'>>;
type MemberView = Pick<TagDefinition,'dataType' | 'address' | 'unit' | 'description'>;
type ArchiveView = { archive: boolean; groups: Omit<HistoryGroup,'tagIds'>[] };
type Delta<K extends string, T> = {
  key: string; tagId: string; kind: K; before: T | null; after: T | null; conflict: boolean; locked: boolean;
};
export type StructureChange = Delta<'tag' | 'retired', MemberView> | Delta<'archive', ArchiveView> | Delta<'alarm', AlarmRule>;
export interface StructurePreview {
  revision: string;
  tags: TagDefinition[];
  changes: StructureChange[];
}

export interface UdtField {
  alarmTemplates?: AlarmTemplate[];
  archiveTemplate?: ArchiveTemplate;
  unit?: string;
  archive?: boolean;
  name: string;
  dataType: TagDataType;
  typeId?:string;
  arrayLen?:number;
  stride?:number;
  offset: string;
  description: string;
}

export interface CustomDataType {
  id: string;
  name: string;
  description: string;
  fields: UdtField[];
}
export type TagQuality = 'good' | 'uncertain' | 'bad';
export type TagValue = boolean | number | string | null;

export interface HistoryGroup {
  enabled?: boolean;
  id: string;
  name: string;
  folder: string;
  tagIds: string[];
  archiveIntervalMs: number;
  archiveDeadband?: number;
  retentionDays: number;
  compressionEnabled: boolean;
  triggerMode: 'cycle' | 'cov' | 'scheduled';
  scheduleTimes?: string[];
  conditionTagId?: string;
  conditionValue?: boolean;
  compressionTolerance?: number;
  compressionMaxSecs?: number;
}

export interface DataTableColumn {
  key: string;
  label: string;
  tagId?: string;
  unit?: string;
}

export interface DataTableConfig {
  id: string;
  name: string;
  folder: string;
  kind: 'custom' | 'alarm_realtime' | 'alarm_history' | 'audit';
  triggerMode: 'cycle' | 'change' | 'manual';
  intervalSecs: number;
  retentionCount: number;
  columns: DataTableColumn[];
  records: Record<string, unknown>[];
}

export type ScriptTrigger = 'manual' | 'start' | 'stop' | 'interval' | 'change' | 'alarm' | 'recipe';

export interface ScriptRecord {
  scriptId: string; name: string; operator: string; trigger: string; ts: string;
  elapsedMs: number; success: boolean; error: string | null;
  lines: string[]; writes: [string, TagValue][]; applied: number;
}
export interface AutomationStatus {
  running: boolean; scheduled: boolean; lagged: number; logs: ScriptRecord[];
  tasks: {id: string; name: string; trigger: ScriptTrigger; owner: string; enabled: boolean;
    stats: {runs: number; running: number; failures: number; skipped: number; lastAt: string; lastMs: number; lastError: string | null} | null}[];
}
export interface AutomationScript {
  trigger?: ScriptTrigger;
  recipeId?: string;
  enabled?: boolean;
  owner?: string;
  intervalMs?: number;
  timeoutMs?: number;
  tagId?: string;
  ruleId?: string;
  alarmState?: string;
  readTags?: string[];
  writeTags?: string[];
  id: string;
  name: string;
  folder: string;
  code: string;
  updatedAt: string;
}

export interface AlarmGroupPolicy {
  stormEnabled: boolean;
  stormCount: number;
  windowSecs: number;
  popup: boolean;
  sound: boolean;
  minSeverity: AlarmSeverity;
  cooldownSecs: number;
}
export interface GroupMetrics {
  total:number; active:number; unacked:number; critical:number; peak:number;
  stormStarts:number; bins:number[]; top:[string,number][];
}
export interface GroupReport {
  start:string; end:string; all:GroupMetrics; groups:Record<string,GroupMetrics>; storms:Record<string,string>;
}
export interface AlarmGroupMeta {
  policy?: Partial<AlarmGroupPolicy>;
  parentId?: string | null;
  tagIds?: string[];
  description?: string;
  id: string;
  name: string;
  folder: string;
}

export interface ImageAsset {
  id: string;
  name: string;
  groupName: string;
  dataUrl: string;
  createdAt: string;
}

export interface RecipeParam {
  group?: string;
  min?: number;
  max?: number;
  readbackTagId?: string;
  tolerance?: number;
  id: string;
  unit: string;
  tagId: string;
  label: string;
  value: boolean | number | string;
}

export interface RecipeVersion {
  id: string; number: number; at: string; author: string; recipe: RecipeConfig;
}
export type RecipeAction = 'apply' | 'retry' | 'restore';
export interface RecipeRun {
  id: string; recipeId: string; versionId: string; version: number; name: string;
  action: RecipeAction; operator: string; startedAt: string; finishedAt: string | null;
  status: string; error: string | null; alarmId: string | null; epoch: number;
  items: {tagId: string; feedback: string; group: string; before: TagValue; target: TagValue;
    actual: TagValue; attempts: number; status: string; error: string | null}[];
}
export interface RecipeConfig {
  template?: boolean;
  retries?: number;
  timeoutMs?: number;
  id: string;
  name: string;
  description: string;
  params: RecipeParam[];
}

export interface PeripheralDevice {
  id: string;
  name: string;
  kind: 'scanner' | 'camera' | 'printer' | 'led_card';
  endpoint: string;
  boundTagId?: string;
  enabled: boolean;
  note: string;
}

export interface DeviceField {
  pattern: string;
  label: string;
  role: 'monitor' | 'switch' | 'setpoint' | 'command';
}

export interface DeviceTemplate {
  id: string;
  name: string;
  version: number;
  width: number;
  height: number;
  nodes: CanvasNode[];
  fields: DeviceField[];
}

export interface ProjectSettings {
  variableGroups?: Record<string,string[]>;
  structureLinks?: Record<string, { instance: StructureInstance; baseline: Record<string, unknown> }>;
  deviceTemplates?: DeviceTemplate[];
  defaultWidth?: number;
  defaultHeight?: number;
  defaultBg?: string;
  sampleIntervalMs?: number;
  retentionDays?: number;
  diskWarningPercent?: number;
  archiveBudgetMiB?: number;
  startPageId?: string;
  udts?: CustomDataType[];
  historyGroups?: HistoryGroup[];
  dataTables?: DataTableConfig[];
  dataTableFolders?: string[];
  alarmGroups?: AlarmGroupMeta[];
  alarmGroupHolds?: Record<string, NonNullable<AlarmRule['suppression']>>;
  scripts?: AutomationScript[];
  imageAssets?: ImageAsset[];
  imageGroups?: string[];
  recipes?: RecipeConfig[];
  recipeVersions?: RecipeVersion[];
  peripherals?: PeripheralDevice[];
  [key: string]: unknown;
}

export interface ProjectI18nEntry {
  key: string;
  'zh-CN': string;
  'en-US': string;
}

export interface ProjectI18n {
  languages?: string[];
  entries?: ProjectI18nEntry[];
}

export interface Project {
  id: string;
  name: string;
  groupName: string;
  description: string;
  status: 'running' | 'stopped' | string;
  settings: ProjectSettings;
  i18n: ProjectI18n;
  createdAt: string;
  updatedAt: string;
}

export interface Acquisition {
  validityMs:number;
  keepLast:boolean;
  conditionTagId:string;
  writeWhen:string;
  feedback?:{tagId:string;timeoutMs:number;tolerance:number}|null;
}

export interface TagPoint {
  details?:{reason:string; receivedAt?:string|null; sourceTs?:string|null; lastGoodAt?:string|null; changedAt?:string|null; failures:number};
  rawValue?: TagValue;
  tagId: string;
  value: TagValue;
  ts: string;
  quality: TagQuality;
}

export interface LinearScale { rawMin: number; rawMax: number; engMin: number; engMax: number }
export interface NumericConfig { decimals?: number; readMin?: number; readMax?: number; scale?: LinearScale }
export interface TagFormat {
  labels:Record<string,string>;
  encoding:'utf8'|'ascii'|'gbk';
  timeUnit:''|'s'|'ms'|'iso';
  utc:boolean;
}
export type ProcessingStep =
  | {kind:'mean'|'median'; window:number}
  | {kind:'ema'; alpha:number}
  | {kind:'curve'; points:[number,number][]}
  | {kind:'guard'; low:number;high:number;jump?:number|null;action:'bad'|'hold'|'clamp'|'replace';replacement?:number|null}
  | {kind:'debounce';threshold:number;samples:number;stableMs:number}
  | {kind:'integrate';initial:number;seconds:number;gapMs:number}
  | {kind:'pulse';threshold:number;initial:number;increment:number;edge:'rising'|'falling'|'both';gapMs:number};
export interface ProcessingRow {ms:number; input:number|null; value:TagValue; trace:number[]; quality:TagQuality; reason:string}
export interface TagDefinition {
  processing?:ProcessingStep[];
  format?:TagFormat;
  acquisition?:Acquisition;
  numeric?: NumericConfig;
  expression?: string;
  initialValue?: TagValue;
  retain?: boolean;
  id: string;
  projectId?: string | null;
  deviceId: string;
  name: string;
  scope: TagScope | string;
  groupName: string;
  dataType: TagDataType;
  udtName?: string | null;
  unit: string;
  address: string;
  writable: boolean;
  pollIntervalMs: number;
  acquisitionMode: AcquisitionMode | string;
  byteOrder: ByteOrder | string;
  minValue: number | null;
  maxValue: number | null;
  deadband: number;
  archive: boolean;
  description: string;
}

export interface TagWithSnapshot extends TagDefinition {
  current: TagPoint | null;
}

export type OfflinePolicy = { enabled: boolean; delaySecs: number; severity: AlarmSeverity };

export interface ConnectionEvent extends AuditLogRecord {
  payload: { deviceId: string; deviceName: string; protocol: string; occurredAt: string; from: string; to: string; outageMs: number | null };
}

export interface DriverSpec {
  id: string; label: string; family: string; defaultPort: number;
  transport: 'tcp_udp' | 'tcp' | 'rtu_over_tcp' | 'serial' | 'broker' | 'local';
}
export interface StationDiagnostics {
  unitId: number; tagCount: number; goodTags: number; badTags: number;
  requests: number; failures: number; lastSuccess: string | null; lastError: string | null;
}

export interface DeviceStatus {
  opcua?: { monitored:number; publishingMs:number; notifications:number };
  fins?: { cpu:string; transport:string; dna:number; da1:number; da2:number; sna:number; sa1:number; sa2:number; gct:number;
    peerNode:number|null; localPort:number|null; wordOrder:string; maxWords:number; maxBits:number };
  mc?: { cpu:string; frame:string; transport:string; networkNo:number; pcNo:number; moduleIo:number; stationNo:number; maxWords:number; maxBits:number };
  s7?: { cpu:string; localTsap:string; remoteTsap:string; requestedPdu:number; negotiatedPdu:number|null };
  stations?: Record<string, StationDiagnostics>;
  deviceId: string;
  name: string;
  protocol: string;
  statusSince: string | null;
  offlineAlarm: OfflinePolicy;
  alarmActive: boolean;
  status: 'stopped' | 'disabled' | 'idle' | 'connecting' | 'online' | 'offline' | 'degraded' | 'fault';
  tagCount: number;
  blockCount: number;
  goodTags: number;
  badTags: number;
  readRequests: number;
  writeRequests: number;
  successfulRequests: number;
  exceptions: number;
  decodeErrors: number;
  timeouts: number;
  transportErrors: number;
  reconnects: number;
  skippedPolls: number;
  retryInMs: number | null;
  lastRttMs: number | null;
  lastSuccess: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

export interface DeviceConfig {
  id: string;
  projectId?: string | null;
  name: string;
  driverType: string;
  config: Record<string, unknown>;
  enabled: boolean;
}

export type SymbolType =
  | 'component'
  | 'fan'
  | 'motor'
  | 'compressor'
  | 'conveyor'
  | 'mixer'
  | 'heat_exchanger'
  | 'transformer'
  | 'breaker'
  | 'pump'
  | 'valve'
  | 'tank'
  | 'pipe'
  | 'gauge'
  | 'value_card'
  | 'indicator'
  | 'control_button'
  | 'nav_button'
  | 'popup_button'
  | 'dropdown'
  | 'alarm_table'
  | 'trend'
  | 'bar_chart'
  | 'metric'
  | 'status_grid'
  | 'stat_card'
  | 'ranking'
  | 'alarm_summary'
  | 'text'
  | 'rect'
  | 'circle'
  | 'line'
  | 'image'
  | 'numeric_input'
  | 'permission_manager'
  | 'log_manager';

export interface NodeStyleConfig {
  backgroundColor?: string; // 'transparent' or hex
  borderStyle?: 'solid' | 'dashed' | 'dotted';
  borderWidth?: number;
  borderColor?: string;
  borderRadius?: number;
  shadowMode?: 'none' | 'outer' | 'inner';
  opacity?: number; // 0..100
  fontSize?: number;
  textColor?: string;
  textAlign?: 'left' | 'center' | 'right';
  fontBold?: boolean;
  fontItalic?: boolean;
  fontUnderline?: boolean;
  fontFamily?: string;
  letterSpacing?: number;
  lineHeight?: number;
  lockAspect?: boolean;
}

export interface NodeAnimationConfig {
  tagId?: string;
  min?: number;
  max?: number;
  offsetX?: number;
  offsetY?: number;
  degrees?: number;
  scalePercent?: number;
  tint?: string;
  fill?: boolean;
  visibleTagId?: string;
  visibleOp?: 'always' | 'eq1' | 'eq0' | 'gt' | 'lt';
  visibleValue?: number;
  blinkTagId?: string;
  blinkOp?: 'none' | 'eq1' | 'gt' | 'lt';
  blinkValue?: number;
}

export interface NodeEventAction {
  trigger: 'click';
  action: 'none' | 'write_tag' | 'navigate_screen' | 'open_popup' | 'run_script';
  tagId?: string;
  value?: string;
  targetScreenId?: string;
  scriptId?: string;
  confirm?: boolean;
}

export interface EndpointAnchor {
  nodeId: string;
  side: 'left' | 'right' | 'top' | 'bottom';
}

export interface CanvasNode {
  anchors?: { start?: EndpointAnchor; end?: EndpointAnchor };
  runtimeReadOnly?: boolean;
  id: string;
  type: SymbolType;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  locked?: boolean;
  hidden?: boolean;
  groupId?: string;
  tagId?: string;
  style?: NodeStyleConfig;
  animation?: NodeAnimationConfig;
  events?: NodeEventAction[];
  props: Record<string, unknown>;
}

export interface ScreenContent {
  theme?: string;
  nodes: CanvasNode[];
}

export interface Screen {
  id: string;
  projectId: string;
  name: string;
  folder: string;
  width: number;
  height: number;
  background: string;
  schemaVersion: number;
  content: ScreenContent;
  updatedAt: string;
}

export interface HealthStatus {
  status: string;
  storageBackend: string;
  uptimeSecs: number;
  activeWsClients: number;
  tagCount: number;
}

export interface HistoryPoint {
  ts: string;
  value: TagValue;
  quality: TagQuality;
}

export type AlarmSeverity = 'info' | 'warning' | 'critical';
export type AlarmCondition = 'high_high' | 'high' | 'low' | 'low_low' | 'bit' | 'rate_rise' | 'rate_fall' | 'rate_change' | 'gt' | 'gte' | 'lt' | 'lte' | 'eq_bool' | 'comm_bad';
export type AlarmState =
  | 'active_unacked'
  | 'active_acked'
  | 'cleared_unacked'
  | 'cleared_acked';

export interface AlarmRule {
  thresholdTagId?: string;
  inhibitTagId?: string;
  bitIndex?: number;
  suppression?: { operator: string; reason: string; startedAt: string; until: string } | null;
  id: string;
  projectId?: string | null;
  name: string;
  tagId: string;
  condition: AlarmCondition;
  threshold: number | null;
  severity: AlarmSeverity;
  deadband: number;
  delaySecs: number;
  message: string;
  enabled: boolean;
}

export interface AlarmHistory {
  page: number;
  pageSize: number;
  events: AlarmEvent[];
  stats: {
    total: number;
    active: number;
    unacked: number;
    severity: Partial<Record<AlarmSeverity, number>>;
    states: Partial<Record<AlarmState, number>>;
    avgAckSecs: number | null;
    avgDurationSecs: number | null;
    topRules: [string, number][];
  };
}

export interface AlarmEvent {
  detail: {
    rule: AlarmRule | null;
    groupNotice?: {groups:string[]; popup:boolean; sound:boolean; stormStarts:string[]; stormUntil:Record<string,string>};
    effectiveThreshold?: number;
    sourceValue?: string;
    clearReason: string | null;
    clearValue: string | null;
    ackNote: string | null;
  };
  id: string;
  ruleId: string;
  ruleName: string;
  tagId: string;
  severity: AlarmSeverity;
  state: AlarmState;
  message: string;
  triggerValue: string;
  triggeredAt: string;
  ackedAt: string | null;
  ackedBy: string | null;
  clearedAt: string | null;
}

export interface AuditLogRecord {
  id: number;
  ts: string;
  operator: string;
  action: string;
  target: string;
  payload: Record<string, unknown>;
  success: boolean;
  message: string;
}

export interface SymbolTemplate {
  id: string;
  name: string;
  nodes: CanvasNode[];
}

export type WorkbenchModule =
  | 'variables'
  | 'pages'
  | 'history'
  | 'base'
  | 'data'
  | 'alarms'
  | 'i18n'
  | 'peripherals'
  | 'connectivity'
  | 'automation';

export type ShellView = 'hub' | 'workbench' | 'runtime';

export interface HistoryCursor { tagId: string; ts: string; count: number }
export interface HistoryUsage { tagId: string; points: number; bytes: number }
export interface HistoryFilter { tagIds: string[]; start: string; end: string; quality?: TagQuality }

export interface TrendRequest {
  tagIds: string[];
  start: string;
  end: string;
  mode: 'minmax' | 'avg' | 'min' | 'max';
  maxPoints: number;
}

export interface TrendSeries {
  tagId: string;
  points: { ts: string; value: number | null; quality: TagQuality }[];
  downsampled: boolean;
  bucketMs: number | null;
  stats: {
    count: number;
    validCount: number;
    firstSample: string | null;
    lastSample: string | null;
    badCount: number;
    uncertainCount: number;
    min: number | null;
    max: number | null;
    avg: number | null;
    first: number | null;
    last: number | null;
  };
}

export interface TrendReport extends TrendRequest {
  series: TrendSeries[];
}
