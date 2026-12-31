import { create } from 'zustand';
import { connection, scadaApi } from '../transport/api';
import type { Project, ShellView, WorkbenchModule } from '../types/scada';

interface ProjectStoreState {
  projects: Project[];
  activeProjectId: string | null;
  shellView: ShellView;
  activeModule: WorkbenchModule;
  locale: 'zh-CN' | 'en-US';
  loading: boolean;

  loadProjects: () => Promise<void>;
  createProject: (name: string, groupName: string, description: string) => Promise<Project>;
  updateActiveProject: (patch: {
    name?: string;
    groupName?: string;
    description?: string;
    status?: string;
    settings?: Project['settings'];
    i18n?: Project['i18n'];
  }) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;

  openWorkbench: (projectId: string, module?: WorkbenchModule) => void;
  launchRuntime: (projectId: string) => void;
  backToHub: () => void;
  setActiveModule: (mod: WorkbenchModule) => void;
  toggleLocale: () => void;
}

export const useProjectStore = create<ProjectStoreState>((set, get) => ({
  projects: [],
  activeProjectId: null,
  shellView: 'hub',
  activeModule: 'pages',
  locale: 'zh-CN',
  loading: false,

  loadProjects: async () => {
    set({ loading: true });
    try {
      const projects = await scadaApi.listProjects();
      set({ projects, loading: false });
    } catch (err) {
      set({ loading: false });
      throw err;
    }
  },

  createProject: async (name, groupName, description) => {
    const created = await scadaApi.createProject({ name, groupName, description });
    set((s) => ({ projects: [...s.projects, created] }));
    return created;
  },

  updateActiveProject: async (patch) => {
    const { activeProjectId, projects } = get();
    if (!activeProjectId) return;
    const current = projects.find((p) => p.id === activeProjectId);
    if (!current) return;
    const updated = await scadaApi.updateProject(activeProjectId, {
      name: patch.name ?? current.name,
      groupName: patch.groupName ?? current.groupName,
      description: patch.description ?? current.description,
      status: patch.status,
      settings: patch.settings ?? current.settings,
      i18n: patch.i18n ?? current.i18n,
    });
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p)),
    }));
  },

  deleteProject: async (id) => {
    await scadaApi.deleteProject(id);
    set((s) => ({
      projects: s.projects.filter((p) => p.id !== id),
      activeProjectId: s.activeProjectId === id ? null : s.activeProjectId,
      shellView: s.activeProjectId === id ? 'hub' : s.shellView,
    }));
  },

  openWorkbench: (projectId, module = 'pages') => {
    connection.projectId = projectId;
    set({
      activeProjectId: projectId,
      shellView: 'workbench',
      activeModule: module,
    });
  },

  launchRuntime: (projectId) => {
    connection.projectId = projectId;
    set({
      activeProjectId: projectId,
      shellView: 'runtime',
    });
  },

  backToHub: () => {
    connection.projectId = null;
    set({ shellView: 'hub', activeProjectId: null });
    void get().loadProjects().catch(() => {});
  },

  setActiveModule: (activeModule) => set({ activeModule }),

  toggleLocale: () =>
    set((s) => ({ locale: s.locale === 'zh-CN' ? 'en-US' : 'zh-CN' })),
}));
