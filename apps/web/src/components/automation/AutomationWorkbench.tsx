import { dialogs, uniqueName } from '../common/dialogs';
import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  FileCode2,
  FolderPlus,
  IndentDecrease,
  IndentIncrease,
  MessageSquareCode,
  Play,
  Plus,
  Save,
  SaveAll,
  Scissors,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { platform } from '../../platform/adapter';
import { useProjectStore } from '../../stores/useProjectStore';
import { useTagStore } from '../../stores/useTagStore';
import { connection, scadaApi } from '../../transport/api';
import { TaskMonitor, TaskPanel } from './TaskPanel';
import type { AutomationScript, Project } from '../../types/scada';

const DEFAULT_SCRIPTS: AutomationScript[] = [
  {
    id: 'scr_pump_interlock',
    name: '泵站恒压联锁脚本',
    folder: '全局脚本',
    updatedAt: new Date().toISOString(),
    code: `// 泵站巡检示例。调试前请按需配置 VALVE01.OPEN 写入权限。
const pressure = scada.readTag('PIPE.PRESSURE');
const level = scada.readTag('TANK01.LEVEL');
const freq = scada.readTag('PUMP01.FREQ');

scada.log('当前母管压力:', pressure, 'MPa | 清水池液位:', level, '% | 频率:', freq, 'Hz');

if (typeof level === 'number' && level < 20) {
  scada.log('检测到低液位，申请开启 VALVE01.OPEN');
  await scada.writeTag('VALVE01.OPEN', true);
} else {
  scada.log('未触发低液位条件。');
}
`,
  },
  {
    id: 'scr_history_check',
    name: '历史压力统计脚本',
    folder: '全局脚本',
    updatedAt: new Date().toISOString(),
    code: `// 查询 TimescaleDB 最近 15 分钟母管压力历史采样并计算均值
const rows = await scada.queryHistory('PIPE.PRESSURE', 15);
scada.log('查询到历史采样点数:', rows.length);
if (rows.length > 0) {
  const nums = rows.map(r => Number(r.value)).filter(Number.isFinite);
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
  scada.log('15分钟母管平均压力:', avg.toFixed(3), 'MPa');
}
`,
  },
];

const INSTRUCTION_GROUPS = [
  {
    name: '变量',
    items: [
      {
        label: '读取单个变量',
        snippet: `const val = scada.readTag('PIPE.PRESSURE');\nscada.log('读值:', val);\n`,
      },
      {
        label: '读取多个变量',
        snippet: `const vals = scada.readTags(['PIPE.PRESSURE', 'TANK01.LEVEL']);\nscada.log(JSON.stringify(vals));\n`,
      },
      {
        label: '写入单个变量',
        snippet: `await scada.writeTag('PUMP01.FREQ', 45.0);\nscada.log('已暂存频率 45.0 Hz');\n`,
      },
      {
        label: '写入多个变量',
        snippet: `await scada.writeTags({ 'VALVE01.OPEN': true, 'VALVE02.OPEN': true });\n`,
      },
      {
        label: '查询全量历史数据',
        snippet: `const history = await scada.queryHistory('PIPE.PRESSURE', 15);\nscada.log('历史记录条数:', history.length);\n`,
      },
    ],
  },
  {
    name: '数据管理',
    items: [
      {
        label: '查询审计数据',
        snippet: `const audits = await scada.queryAudits(10);\nscada.log('最近审计条数:', audits.length);\n`,
      },
      {
        label: '输出日志消息',
        snippet: `scada.log('脚本检查点执行完成');\n`,
      },
      {
        label: '条件分支模板',
        snippet: `if (Number(scada.readTag('PIPE.PRESSURE')) > 1.0) {\n  scada.log('触发高压保护');\n}\n`,
      },
    ],
  },
];

interface ConsoleLine {
  ts: string;
  level: 'info' | 'error' | 'ok';
  text: string;
}

/**
 * 「自动化」脚本管理 IDE（对照参考图 8）
 * 左侧全局脚本树 + 顶部脚本编辑/运行工具栏 + 带行号代码编辑区 + 右侧「指令/对象」速插区 + 底部实时执行输出台
 */
export const AutomationWorkbench: React.FC<{ project: Project }> = ({ project }) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const tagList = useTagStore((s) => s.definitionList);

  const initialScripts: AutomationScript[] = useMemo(() => {
    if (Array.isArray(project.settings.scripts)) {
      return project.settings.scripts;
    }
    return DEFAULT_SCRIPTS;
  }, [project.settings.scripts]);

  const [scripts, setScripts] = useState<AutomationScript[]>(initialScripts);
  const [openIds, setOpenIds] = useState<string[]>([initialScripts[0]?.id].filter(Boolean));
  const [activeId, setActiveId] = useState<string | null>(initialScripts[0]?.id ?? null);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
  const [scriptQuery, setScriptQuery] = useState('');
  const [rightTab, setRightTab] = useState<'instructions' | 'objects'>('instructions');
  const [bottomTab, setBottomTab] = useState<'output' | 'problems' | 'monitor'>('output');
  const [bottomOpen, setBottomOpen] = useState(true);
  const [consoleLines, setConsoleLines] = useState<ConsoleLine[]>([
    {
      ts: new Date().toLocaleTimeString(),
      level: 'info',
      text: '调试仅预览写入。实际运行需要确认，自动任务需配置触发条件并保存。',
    },
  ]);
  const [problems, setProblems] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [samples, setSamples] = useState<Record<string, string>>({});
  const [expandedInstr, setExpandedInstr] = useState<Record<string, boolean>>({
    变量: true,
    数据管理: true,
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const activeScript = scripts.find((s) => s.id === activeId) ?? null;

  const appendLog = (level: ConsoleLine['level'], text: string) => {
    setConsoleLines((prev) => [
      ...prev.slice(-199),
      { ts: new Date().toLocaleTimeString(), level, text },
    ]);
  };

  const persistAll = async (nextScripts = scripts) => {
    try {
      await updateActiveProject({
        settings: { ...project.settings, scripts: nextScripts },
      });
      const saved = useProjectStore.getState().projects.find(p => p.id === project.id)?.settings.scripts;
      if (saved) setScripts(current => current === nextScripts ? saved : current);
      setDirtyIds(new Set());
      setProblems([]);
      appendLog('ok', '已保存全部 ' + nextScripts.length + ' 个工程脚本');
    } catch(e) {
      const message = e instanceof Error ? e.message : String(e);
      setProblems([message]); setBottomTab('problems'); setBottomOpen(true);
      appendLog('error', message);
    }
  };

  const handleOpenScript = (id: string) => {
    setActiveId(id);
    if (!openIds.includes(id)) setOpenIds((p) => [...p, id]);
  };

  const handleCreateScript = async () => {
    const name = await dialogs.input('新建脚本', `新建脚本-${scripts.length + 1}`, { validate: uniqueName(scripts.map(g => g.name)) });
    if (!name?.trim()) return;
    const created: AutomationScript = {
      id: `scr_${Date.now().toString(36)}`,
      name: name.trim(),
      folder: '全局脚本',
      code: `// ${name.trim()}\nconst v = scada.readTag('PIPE.PRESSURE');\nscada.log('当前压力:', v);\n`,
      updatedAt: new Date().toISOString(),
    };
    const next = [...scripts, created];
    setScripts(next);
    setOpenIds((p) => [...p, created.id]);
    setActiveId(created.id);
    await persistAll(next);
  };

  const handleDeleteScript = async (id: string) => {
    if (!await dialogs.remove('确认删除该脚本？')) return;
    const next = scripts.filter((s) => s.id !== id);
    setScripts(next);
    const nextOpen = openIds.filter((oid) => oid !== id);
    setOpenIds(nextOpen);
    if (activeId === id) setActiveId(nextOpen[nextOpen.length - 1] ?? null);
    await persistAll(next);
  };

  const editScript = (change: Partial<AutomationScript>) => {
    if (!activeScript) return;
    setScripts((prev) =>
      prev.map((s) =>
        s.id === activeScript.id
          ? { ...s, ...change, updatedAt: new Date().toISOString() }
          : s
      )
    );
    setDirtyIds((prev) => new Set(prev).add(activeScript.id));
  };

  const updateActiveCode = (code: string) => editScript({ code });

  const insertAtCursor = (snippet: string) => {
    if (!activeScript) return;
    const ta = textareaRef.current;
    if (!ta) {
      updateActiveCode(`${activeScript.code}\n${snippet}`);
      return;
    }
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const next =
      activeScript.code.slice(0, start) + snippet + activeScript.code.slice(end);
    updateActiveCode(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      const pos = start + snippet.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const toggleCommentLines = () => {
    if (!activeScript || !textareaRef.current) return;
    const ta = textareaRef.current;
    const lines = activeScript.code.split('\n');
    const lineIdx = activeScript.code.slice(0, ta.selectionStart).split('\n').length - 1;
    const cur = lines[lineIdx] ?? '';
    lines[lineIdx] = cur.trimStart().startsWith('//')
      ? cur.replace(/^(\s*)\/\/\s?/, '$1')
      : `// ${cur}`;
    updateActiveCode(lines.join('\n'));
  };

  const adjustIndent = (delta: number) => {
    if (!activeScript || !textareaRef.current) return;
    const ta = textareaRef.current;
    const lines = activeScript.code.split('\n');
    const lineIdx = activeScript.code.slice(0, ta.selectionStart).split('\n').length - 1;
    const cur = lines[lineIdx] ?? '';
    lines[lineIdx] = delta > 0 ? `  ${cur}` : cur.replace(/^ {1,2}/, '');
    updateActiveCode(lines.join('\n'));
  };

  // 安全异步执行当前脚本（对接真实实时库与后端 API）
  const handleRunScript = async (debug: boolean) => {
    if (!activeScript || running || connection.projectId !== project.id) return;
    setRunning(true);
    setProblems([]);
    setBottomOpen(true);
    setBottomTab('output');
    appendLog('info', (debug ? '调试 · ' : '运行 · ') + activeScript.name);
    try {
      const input = samples[activeScript.id]?.trim();
      const result = await scadaApi.runScript(activeScript, debug, debug && input ? JSON.parse(input) : undefined);
      for (const line of result.lines) appendLog('info', line);
      result.writes.forEach(([id, value], i) =>
        appendLog('info', (i < result.applied ? '已写入 ' : '拟写入 ') + id + ' ← ' + JSON.stringify(value)));
      if (!result.success) throw new Error(result.error || '执行失败');
      appendLog('ok', (debug ? '调试完成，未提交写入' : '执行完成') + ' · ' + result.elapsedMs + ' ms');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      appendLog('error', message);
      setProblems([message]);
    } finally { setRunning(false); }
  };

  const lineCount = activeScript ? activeScript.code.split('\n').length : 1;

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[#141417] text-[#e4e4e7]">
      {/* 子页签栏：脚本管理 */}
      <div className="flex h-8 shrink-0 items-center border-b border-[#2b2b31] bg-[#1a1a1f] px-4 text-xs">
        <span className="border-b-2 border-blue-500 py-1.5 font-medium text-blue-400">
          脚本管理
        </span>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* 左侧：全局脚本目录树 */}
        <aside className="flex w-[220px] shrink-0 flex-col border-r border-[#2a2a30] bg-[#1b1b1f] select-none">
          <div className="flex items-center justify-between bg-[#222227] px-2.5 py-2 text-xs font-medium text-zinc-200">
            <span className="flex items-center gap-1.5">
              <Code2 className="h-3.5 w-3.5 text-zinc-400" /> 全局脚本
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void handleCreateScript()}
                title="新建脚本"
                className="rounded p-0.5 text-zinc-400 hover:bg-[#32323a] hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleCreateScript()}
                title="新建目录"
                className="rounded p-0.5 text-zinc-400 hover:bg-[#32323a] hover:text-white"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1 border-b border-[#27272d] px-2 py-1.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
              <input
                value={scriptQuery}
                onChange={(e) => setScriptQuery(e.target.value)}
                placeholder="搜索脚本"
                className="h-6 w-full rounded border border-[#323239] bg-[#141417] pr-2 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              disabled={!activeScript}
              onClick={() =>
                activeScript &&
                platform.exportJsonFile(`${activeScript.name}.script.json`, activeScript)
              }
              title="导出脚本"
              className="rounded p-1 text-zinc-400 hover:text-white disabled:opacity-30"
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 space-y-0.5 overflow-y-auto p-1.5 text-[11px]">
            {scripts
              .filter((s) =>
                !scriptQuery.trim()
                  ? true
                  : s.name.toLowerCase().includes(scriptQuery.trim().toLowerCase())
              )
              .map((s) => {
                const active = s.id === activeId;
                return (
                  <div
                    key={s.id}
                    onClick={() => handleOpenScript(s.id)}
                    className={`group flex cursor-pointer items-center justify-between rounded px-2 py-1.5 ${
                      active
                        ? 'bg-[#3b2f1e] font-medium text-amber-300'
                        : 'text-zinc-300 hover:bg-[#26262d]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-75" />
                      <span className="truncate">{s.name}</span>
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteScript(s.id);
                      }}
                      className="hidden rounded p-0.5 text-zinc-500 group-hover:block hover:text-red-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
          </div>
        </aside>

        {/* 中间：顶部功能区 + 脚本编写区 + 底部输出区 */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* 顶部功能区（对照参考图 8） */}
          <div className="flex h-12 shrink-0 items-center gap-1 overflow-x-auto border-b border-[#2b2b31] bg-[#1e1e23] px-2.5 text-[10px]">
            {(
              [
                {
                  icon: <Save className="h-4 w-4" />,
                  label: '保存',
                  onClick: () => void persistAll(),
                },
                {
                  icon: <SaveAll className="h-4 w-4" />,
                  label: '全部保存',
                  onClick: () => void persistAll(),
                },
                {
                  icon: <Copy className="h-4 w-4" />,
                  label: '复制',
                  onClick: () =>
                    activeScript &&
                    void navigator.clipboard.writeText(activeScript.code),
                },
                {
                  icon: <ClipboardPaste className="h-4 w-4" />,
                  label: '粘贴',
                  onClick: async () => {
                    try {
                      const txt = await navigator.clipboard.readText();
                      if (txt) insertAtCursor(txt);
                    } catch {
                      // ignore clipboard denial
                    }
                  },
                },
                {
                  icon: <Scissors className="h-4 w-4" />,
                  label: '清空代码',
                  onClick: async () => {
                    if (activeScript?.code && await dialogs.decide('清空当前脚本的全部代码？', '清空代码', '清空', true)) updateActiveCode('');
                  },
                },
                {
                  icon: <MessageSquareCode className="h-4 w-4" />,
                  label: '注释',
                  onClick: toggleCommentLines,
                },
                {
                  icon: <IndentIncrease className="h-4 w-4" />,
                  label: '增加缩进',
                  onClick: () => adjustIndent(1),
                },
                {
                  icon: <IndentDecrease className="h-4 w-4" />,
                  label: '减少缩进',
                  onClick: () => adjustIndent(-1),
                },
              ] as const
            ).map((btn) => (
              <button
                key={btn.label}
                type="button"
                disabled={!activeScript}
                onClick={btn.onClick}
                className="flex h-10 min-w-[46px] flex-col items-center justify-center gap-0.5 rounded px-1.5 text-zinc-300 hover:bg-[#2c2c34] hover:text-white disabled:opacity-35"
              >
                {btn.icon}
                <span>{btn.label}</span>
              </button>
            ))}

            <div className="mx-1 h-7 w-px bg-[#303038]" />

            <button type="button" title="只读试运行，预览拟写入的值" disabled={!activeScript || running}
              onClick={() => void handleRunScript(true)}
              className="h-10 min-w-12 rounded bg-blue-500/15 text-blue-300 hover:bg-blue-500/30 disabled:opacity-40">调试</button>
            <button
              type="button"
              disabled={!activeScript || running}
              onClick={() => void handleRunScript(false)}
              className="flex h-10 min-w-[52px] flex-col items-center justify-center gap-0.5 rounded bg-emerald-600/20 px-2.5 text-emerald-300 hover:bg-emerald-600/35 disabled:opacity-40"
            >
              <Play className="h-4 w-4 fill-current" />
              <span>{running ? '运行中' : '运行'}</span>
            </button>
          </div>

          {/* 打开脚本标签条 */}
          <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-[#27272d] bg-[#19191d] px-1.5 text-[11px]">
            {openIds.map((id) => {
              const s = scripts.find((item) => item.id === id);
              if (!s) return null;
              const isCur = id === activeId;
              return (
                <div
                  key={id}
                  onClick={() => setActiveId(id)}
                  className={`flex h-6 cursor-pointer items-center gap-2 rounded-t px-2.5 ${
                    isCur
                      ? 'border-t-2 border-blue-500 bg-[#141417] text-zinc-100'
                      : 'bg-[#212126] text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <span>{s.name}</span>
                  {dirtyIds.has(id) ? (
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                  ) : null}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      const next = openIds.filter((oid) => oid !== id);
                      setOpenIds(next);
                      if (activeId === id) setActiveId(next[next.length - 1] ?? null);
                    }}
                    className="rounded p-0.5 text-zinc-500 hover:text-white"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>

          {activeScript && <TaskPanel key={activeScript.id} script={activeScript} tags={tagList} edit={editScript}
            sample={samples[activeScript.id] ?? ''} setSample={value => setSamples(prev => ({...prev, [activeScript.id]: value}))} />}
          {/* 脚本编写区（带行号） */}
          <div className="relative flex min-h-0 flex-1 overflow-hidden bg-[#121215]">
            {activeScript ? (
              <div className="flex flex-1 overflow-auto font-mono text-xs leading-6">
                <div className="w-11 shrink-0 border-r border-[#24242b] bg-[#16161a] py-2 pr-2.5 text-right text-zinc-600 select-none">
                  {Array.from({ length: lineCount }, (_, i) => (
                    <div key={i}>{i + 1}</div>
                  ))}
                </div>
                <textarea
                  ref={textareaRef}
                  value={activeScript.code}
                  onChange={(e) => updateActiveCode(e.target.value)}
                  spellCheck={false}
                  className="min-h-full flex-1 resize-none bg-transparent p-2 text-zinc-100 focus:outline-none"
                />
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
                在左侧单击或新建一个全局脚本开始编写
              </div>
            )}
          </div>

          {/* 底部：问题 / 输出 控制台 */}
          <div
            className={`flex shrink-0 flex-col border-t border-[#2b2b31] bg-[#18181c] ${
              bottomOpen ? bottomTab === 'monitor' ? 'h-[42%]' : 'h-44' : 'h-8'
            }`}
          >
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-[#25252c] px-3 text-[11px]">
              <div className="flex items-center gap-4">
                <button
                  type="button"
                  onClick={() => {
                    setBottomTab('problems');
                    setBottomOpen(true);
                  }}
                  className={
                    bottomTab === 'problems'
                      ? 'font-medium text-blue-400'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }
                >
                  问题 ({problems.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBottomTab('output');
                    setBottomOpen(true);
                  }}
                  className={
                    bottomTab === 'output'
                      ? 'font-medium text-blue-400'
                      : 'text-zinc-400 hover:text-zinc-200'
                  }
                >
                  输出
                </button>
                <button type="button" className={bottomTab === 'monitor' ? 'text-blue-400' : 'text-zinc-400'}
                  onClick={() => { setBottomTab('monitor'); setBottomOpen(true); }}>任务监控</button>
              </div>
              <div className="flex items-center gap-1.5 text-zinc-400">
                <button
                  type="button"
                  onClick={() => {
                    setConsoleLines([]);
                    setProblems([]);
                  }}
                  title="清空输出"
                  className="rounded p-1 hover:bg-[#2c2c34] hover:text-white"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setBottomOpen((v) => !v)}
                  className="rounded p-1 hover:bg-[#2c2c34] hover:text-white"
                >
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition ${bottomOpen ? '' : 'rotate-180'}`}
                  />
                </button>
              </div>
            </div>

            {bottomOpen ? (
              <div className="flex-1 overflow-y-auto p-2.5 font-mono text-[11px] leading-5">
                {bottomTab === 'monitor' ? <TaskMonitor /> : bottomTab === 'output' ? (
                  consoleLines.length === 0 ? (
                    <div className="text-zinc-600">暂无输出</div>
                  ) : (
                    consoleLines.map((l, idx) => (
                      <div
                        key={idx}
                        className={
                          l.level === 'error'
                            ? 'text-red-400'
                            : l.level === 'ok'
                              ? 'text-emerald-400'
                              : 'text-zinc-300'
                        }
                      >
                        <span className="mr-2 text-zinc-600">[{l.ts}]</span>
                        {l.text}
                      </div>
                    ))
                  )
                ) : problems.length === 0 ? (
                  <div className="text-emerald-400/80">未检测到语法或运行错误</div>
                ) : (
                  problems.map((p, i) => (
                    <div key={i} className="text-red-400">
                      ✕ {p}
                    </div>
                  ))
                )}
              </div>
            ) : null}
          </div>
        </div>

        {/* 右侧：指令 / 对象 速插区（对照参考图 8） */}
        <aside className="flex w-[224px] shrink-0 flex-col border-l border-[#2a2a30] bg-[#1b1b1f] select-none">
          <div className="grid grid-cols-2 border-b border-[#2b2b32] text-xs font-medium">
            <button
              type="button"
              onClick={() => setRightTab('instructions')}
              className={`py-2 ${
                rightTab === 'instructions'
                  ? 'border-b-2 border-blue-500 text-blue-400'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              指令
            </button>
            <button
              type="button"
              onClick={() => setRightTab('objects')}
              className={`py-2 ${
                rightTab === 'objects'
                  ? 'border-b-2 border-blue-500 text-blue-400'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              对象
            </button>
          </div>

          {rightTab === 'instructions' ? (
            <div className="flex-1 overflow-y-auto p-2 text-[11px]">
              {INSTRUCTION_GROUPS.map((grp) => {
                const open = expandedInstr[grp.name] !== false;
                return (
                  <div key={grp.name} className="mb-2">
                    <div
                      onClick={() =>
                        setExpandedInstr((p) => ({ ...p, [grp.name]: !open }))
                      }
                      className="flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-zinc-300 hover:bg-[#26262d]"
                    >
                      {open ? (
                        <ChevronDown className="h-3 w-3 text-zinc-500" />
                      ) : (
                        <ChevronRight className="h-3 w-3 text-zinc-500" />
                      )}
                      <span>{grp.name}</span>
                    </div>
                    {open
                      ? grp.items.map((item) => (
                          <button
                            key={item.label}
                            type="button"
                            onClick={() => insertAtCursor(item.snippet)}
                            title="点击插入代码片段"
                            className="mt-0.5 flex w-full items-center gap-1.5 rounded py-1.5 pr-2 pl-6 text-left text-zinc-400 hover:bg-[#26262f] hover:text-blue-300"
                          >
                            <span className="rounded bg-[#2b2b34] px-1 font-mono text-[9px] text-blue-400">
                              fn
                            </span>
                            <span>{item.label}</span>
                          </button>
                        ))
                      : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex-1 space-y-0.5 overflow-y-auto p-2 text-[11px]">
              <div className="px-1.5 py-1 text-[10px] text-zinc-500">
                点击插入变量名到光标处
              </div>
              {tagList.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => insertAtCursor(JSON.stringify(t.id))}
                  className="flex w-full items-center justify-between rounded px-2 py-1 text-left font-mono text-zinc-300 hover:bg-[#26262f] hover:text-blue-300"
                >
                  <span className="truncate">{t.id}</span>
                  <span className="ml-1 truncate text-[10px] text-zinc-500">
                    {t.name}
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
