import { dialogs, uniqueName } from '../common/dialogs';
import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Download,
  FolderPlus,
  Pencil,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  SYMBOL_PALETTE,
  type SymbolPaletteItem,
} from '../../stores/useEditorStore';
import { useProjectStore } from '../../stores/useProjectStore';
import { MachineGraphic } from '../symbols/MachineGraphic';
import { isMachine } from '../symbols/machineCatalog';
import { Pipe, Pump, Tank, Valve } from '../symbols/ProcessEquipment';
import type { ImageAsset, Project } from '../../types/scada';

const BUILTIN_DECOR_ASSETS: ImageAsset[] = [
  {
    id: 'builtin_header_bar',
    name: '大标题科技装饰条.svg',
    groupName: '内置大屏素材',
    createdAt: '',
    dataUrl:
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 56"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0%" stop-color="#0ea5e9" stop-opacity="0.1"/><stop offset="50%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#10b981" stop-opacity="0.1"/></linearGradient></defs><path d="M10 42 L60 42 L85 16 L715 16 L740 42 L790 42" fill="none" stroke="url(#g)" stroke-width="3"/><circle cx="10" cy="42" r="4" fill="#38bdf8"/><circle cx="790" cy="42" r="4" fill="#10b981"/><rect x="120" y="20" width="28" height="4" fill="#f59e0b"/></svg>`
      ),
  },
  {
    id: 'builtin_tech_panel',
    name: '科技感边框底板.svg',
    groupName: '内置大屏素材',
    createdAt: '',
    dataUrl:
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 240"><rect x="4" y="4" width="392" height="232" rx="6" fill="#0f172a" fill-opacity="0.72" stroke="#1e3a5f" stroke-width="2"/><path d="M4 28 L4 4 L28 4 M372 4 L396 4 L396 28 M396 212 L396 236 L372 236 M28 236 L4 236 L4 212" fill="none" stroke="#38bdf8" stroke-width="3"/></svg>`
      ),
  },
  {
    id: 'builtin_glow_badge',
    name: '发光状态节点.svg',
    groupName: '内置大屏素材',
    createdAt: '',
    dataUrl:
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><defs><radialGradient id="rg"><stop offset="0%" stop-color="#38bdf8" stop-opacity="0.9"/><stop offset="60%" stop-color="#0284c7" stop-opacity="0.3"/><stop offset="100%" stop-color="#0284c7" stop-opacity="0"/></radialGradient></defs><circle cx="60" cy="60" r="56" fill="url(#rg)"/><rect x="34" y="34" width="52" height="52" rx="8" fill="#0c4a6e" stroke="#38bdf8" stroke-width="3"/><rect x="48" y="48" width="24" height="24" rx="4" fill="#7dd3fc"/></svg>`
      ),
  },
];

interface ImageLibraryDrawerProps {
  project: Project;
  onClose: () => void;
  onInsertSymbol: (item: SymbolPaletteItem) => void;
  onInsertImage: (asset: ImageAsset) => void;
}

function IndustrialThumbnail({item}:{item:SymbolPaletteItem}) {
  const type=item.type;
  if (isMachine(type)) return <MachineGraphic type={type} accent="#38bdf8" state="on" position/>;
  if (type==='pump') return <Pump running={false} fault={false}/>;
  if (type==='valve') return <Valve open/>;
  if (type==='tank') return <div className="h-full w-12"><Tank level={62} label="" reading="" min={0} max={100} color="#38bdf8" alert={false}/></div>;
  if (type==='pipe') return <div className="h-5 w-20"><Pipe active unknown={false}
    node={{id:'sample',type,name:item.label,x:0,y:0,width:80,height:20,props:{...item.defaultProps,flowStyle:'steady'}}}/></div>;
  return null;
}

/**
 * 「图库素材」抽屉 + 「导入图片」弹窗（严格对照参考图 2 & 3）
 */
export const ImageLibraryDrawer: React.FC<ImageLibraryDrawerProps> = ({
  project,
  onClose,
  onInsertSymbol,
  onInsertImage,
}) => {
  const updateActiveProject = useProjectStore((s) => s.updateActiveProject);
  const [tab, setTab] = useState<'images' | 'materials'>('images');
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [showImportModal, setShowImportModal] = useState(false);
  const [importGroup, setImportGroup] = useState('未命名分组');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const userAssets: ImageAsset[] = useMemo(
    () => (Array.isArray(project.settings.imageAssets) ? project.settings.imageAssets : []),
    [project.settings.imageAssets]
  );

  const customGroups: string[] = useMemo(() => {
    const base = Array.isArray(project.settings.imageGroups)
      ? project.settings.imageGroups
      : ['未命名分组'];
    return Array.from(new Set(['未命名分组', ...base]));
  }, [project.settings.imageGroups]);

  const allAssets = useMemo(
    () => [...BUILTIN_DECOR_ASSETS, ...userAssets],
    [userAssets]
  );

  const groupedImages = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<string, ImageAsset[]>();
    map.set('内置大屏素材', []);
    for (const g of customGroups) map.set(g, []);
    for (const a of allAssets) {
      if (q && !a.name.toLowerCase().includes(q)) continue;
      const g = a.groupName || '未命名分组';
      const arr = map.get(g) ?? [];
      arr.push(a);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [allAssets, customGroups, query]);

  const persistAssets = async (nextAssets: ImageAsset[], nextGroups = customGroups) => {
    await updateActiveProject({
      settings: {
        ...project.settings,
        imageAssets: nextAssets,
        imageGroups: nextGroups,
      },
    });
  };

  const handleCreateGroup = async () => {
    const g = await dialogs.input('新建图片分组', `分组${customGroups.length + 1}`, { validate: uniqueName(customGroups) });
    if (!g?.trim()) return;
    await persistAssets(userAssets, Array.from(new Set([...customGroups, g.trim()])));
  };

  const handleFilesPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;
    const loaded: ImageAsset[] = [];
    for (const f of files) {
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.readAsDataURL(f);
      });
      loaded.push({
        id: `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name: f.name,
        groupName: importGroup,
        dataUrl,
        createdAt: new Date().toISOString(),
      });
    }
    await persistAssets([...userAssets, ...loaded]);
    setShowImportModal(false);
    e.target.value = '';
  };

  const industrialItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups = new Map<string,SymbolPaletteItem[]>();
    for(const item of SYMBOL_PALETTE) {
      if (item.drawer!=='industrial' || ![item.label,item.type,item.subGroup].some(s=>s.includes(q))) continue;
      const items=groups.get(item.subGroup) ?? [];
      items.push(item);
      groups.set(item.subGroup,items);
    }
    return [...groups];
  }, [query]);

  return (
    <div className="flex w-[264px] flex-col border-l border-[#2a2a30] bg-[#1b1b20] shadow-2xl">
      <div className="flex items-center justify-between border-b border-[#2c2c34] bg-[#222228] px-3 py-2 text-xs font-medium text-zinc-200">
        <span>图库素材</span>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-zinc-400 hover:bg-[#32323c] hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 图片 | 素材 双页签（对照参考图 2） */}
      <div className="grid grid-cols-2 border-b border-[#2a2a32] text-xs font-medium">
        <button
          type="button"
          onClick={() => setTab('images')}
          className={`py-2 ${
            tab === 'images'
              ? 'bg-[#3b2f1e] text-amber-300'
              : 'text-zinc-400 hover:text-zinc-200'
          }`}
        >
          图片
        </button>
        <button
          type="button"
          onClick={() => setTab('materials')}
          className={`py-2 ${
            tab === 'materials'
              ? 'bg-[#3b2f1e] text-amber-300'
              : 'text-zinc-400 hover:text-zinc-200'
          }`}
        >
          素材
        </button>
      </div>

      {/* 搜索 + 上传图片 + 新建分组 */}
      <div className="flex items-center gap-1 border-b border-[#27272e] p-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索素材"
            className="h-6 w-full rounded border border-[#32323b] bg-[#141418] pr-1.5 pl-6 text-[11px] text-zinc-200 placeholder-zinc-600 focus:border-blue-500 focus:outline-none"
          />
        </div>
        {tab === 'images' ? (
          <>
            <button
              type="button"
              onClick={() => setShowImportModal(true)}
              className="flex h-6 items-center gap-1 rounded border border-[#3a3a45] bg-[#282830] px-2 text-[11px] text-zinc-200 hover:bg-blue-600 hover:text-white"
            >
              <Upload className="h-3 w-3" /> 上传图片
            </button>
            <button
              type="button"
              onClick={() => void handleCreateGroup()}
              title="新建图片分组"
              className="flex h-6 w-6 items-center justify-center rounded border border-[#3a3a45] bg-[#282830] text-zinc-300 hover:text-white"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </>
        ) : null}
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-2.5 text-xs">
        {tab === 'images' ? (
          groupedImages.map(([group, assets]) => {
            const isClosed = Boolean(collapsed[group]);
            return (
              <div key={group}>
                <div
                  onClick={() =>
                    setCollapsed((p) => ({ ...p, [group]: !isClosed }))
                  }
                  className="mb-1.5 flex cursor-pointer items-center justify-between rounded px-1 py-0.5 text-[11px] text-zinc-400 hover:bg-[#26262f]"
                >
                  <span className="flex items-center gap-1">
                    {isClosed ? (
                      <ChevronRight className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                    {group} ({assets.length})
                  </span>
                </div>
                {!isClosed ? (
                  assets.length === 0 ? (
                    <div className="rounded border border-dashed border-[#2d2d36] py-3 text-center text-[10px] text-zinc-600">
                      点击「上传图片」添加本地素材
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-1.5">
                      {assets.map((asset) => {
                        const isBuiltin = asset.id.startsWith('builtin_');
                        return (
                          <div
                            key={asset.id}
                            onClick={() => onInsertImage(asset)}
                            title="点击插入到画布"
                            className="group relative flex cursor-pointer flex-col overflow-hidden rounded border border-[#2f2f38] bg-[#141418] p-1 hover:border-blue-500"
                          >
                            <div className="flex h-14 items-center justify-center overflow-hidden rounded bg-[#0d0e12]">
                              <img
                                src={asset.dataUrl}
                                alt={asset.name}
                                className="max-h-full max-w-full object-contain"
                              />
                            </div>
                            <div className="mt-1 truncate text-center text-[10px] text-zinc-400">
                              {asset.name}
                            </div>
                            <div
                              onClick={(e) => e.stopPropagation()}
                              className="absolute inset-x-1 top-1 hidden items-center justify-center gap-1 rounded bg-black/75 py-1 group-hover:flex"
                            >
                              <button
                                type="button"
                                onClick={() => onInsertImage(asset)}
                                title="插入画布"
                                className="text-blue-400 hover:text-white"
                              >
                                <Download className="h-3 w-3" />
                              </button>
                              {!isBuiltin ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const nextName = await dialogs.input('重命名图片', asset.name);
                                      if (!nextName?.trim()) return;
                                      await persistAssets(
                                        userAssets.map((a) =>
                                          a.id === asset.id
                                            ? { ...a, name: nextName.trim() }
                                            : a
                                        )
                                      );
                                    }}
                                    title="重命名"
                                    className="text-zinc-300 hover:text-white"
                                  >
                                    <Pencil className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void persistAssets(
                                        userAssets.filter((a) => a.id !== asset.id)
                                      )
                                    }
                                    title="删除"
                                    className="text-red-400 hover:text-red-300"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )
                ) : null}
              </div>
            );
          })
        ) : (
          <div>
            <p className="mb-2 text-[11px] text-zinc-400">{industrialItems.length?'单击插入或拖到画布':'没有匹配的工业图元'}</p>
            {industrialItems.map(([group,items])=><section key={group} className="mb-3">
              <h4 className="mb-1.5 text-xs font-medium text-zinc-300">{group}</h4>
              <div className="grid grid-cols-2 gap-1.5">
                {items.map(item=><button type="button" key={item.type} draggable title={'插入'+item.label}
                  onDragStart={e=>e.dataTransfer.setData('application/scada-symbol',item.type)}
                  onClick={e=>{if(e.detail<2) onInsertSymbol(item);}}
                  className="cursor-grab rounded-md border border-[#333540] bg-[#131b26] px-2 py-1.5 text-center text-[11px] text-zinc-200 hover:border-sky-500 hover:bg-[#1a2a3d]">
                  <span aria-hidden className="pointer-events-none mb-1 flex h-14 items-center justify-center">
                    <IndustrialThumbnail item={item}/>
                  </span>
                  {item.label}
                </button>)}
              </div>
            </section>)}
          </div>
        )}
      </div>

      {/* 「导入图片」弹窗（严格对照参考图 3） */}
      {showImportModal ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md overflow-hidden rounded-lg border border-[#343642] bg-[#1e2028] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#2b2d38] bg-[#242731] px-4 py-2.5 text-sm font-medium text-zinc-100">
              <span className="mx-auto">导入图片</span>
              <button
                type="button"
                onClick={() => setShowImportModal(false)}
                className="rounded p-0.5 text-zinc-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-5 text-xs">
              <select
                value={importGroup}
                onChange={(e) => setImportGroup(e.target.value)}
                className="h-9 w-full rounded border border-[#383b4a] bg-[#282b36] px-3 text-zinc-100 focus:border-blue-500 focus:outline-none"
              >
                {customGroups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
              <p className="text-zinc-400">支持批量上传 JPG/JPEG/PNG/GIF/SVG</p>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".jpg,.jpeg,.png,.gif,.svg,image/*"
                className="hidden"
                onChange={(e) => void handleFilesPicked(e)}
              />
              <div className="flex justify-end gap-2 pt-4">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-8 rounded bg-blue-600 px-5 font-medium text-white hover:bg-blue-500"
                >
                  选择图片
                </button>
                <button
                  type="button"
                  onClick={() => setShowImportModal(false)}
                  className="h-8 rounded border border-[#3b3f4f] bg-[#2a2d38] px-5 text-zinc-300 hover:bg-[#343846]"
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
