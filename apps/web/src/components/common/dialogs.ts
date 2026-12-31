import { create } from 'zustand';

type Values = Record<string, string>;
export interface DialogField {
  key: string;
  label: string;
  initial?: string;
  optional?: boolean;
  placeholder?: string;
  hint?: string;
  options?: { value: string; label: string }[];
  integer?: { min: number; max?: number };
  validate?: (value: string, values: Values) => string | undefined;
}

interface DialogOptions {
  title: string;
  description?: string;
  action?: string;
  tone?: 'danger' | 'notice' | 'confirm' | 'form';
  fields?: DialogField[];
}

interface Request extends DialogOptions {
  id: number;
  resolve: (result: Values | null) => void;
}

let serial = 0;
export const useDialogQueue = create<Request[]>(() => []);

function open(options: DialogOptions) {
  return new Promise<Values | null>(resolve => {
    useDialogQueue.setState(queue => [...queue, { ...options, id: ++serial, resolve }], true);
  });
}

export function finishDialog(request: Request, result: Values | null) {
  if (useDialogQueue.getState()[0] !== request) return;
  useDialogQueue.setState(queue => queue.slice(1), true);
  request.resolve(result);
}

export function fieldError(field: DialogField, values: Values) {
  const value = values[field.key];
  if (!value && !field.optional) return '请填写' + field.label;
  if (field.integer && value) {
    const { min, max } = field.integer;
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || (max != null && n > max)) {
      return max == null ? '请输入不小于 ' + min + ' 的整数' : '请输入 ' + min + ' 至 ' + max + ' 之间的整数';
    }
  }
  return field.validate?.(value, values);
}

export const dialogs = {
  form: (title: string, fields: DialogField[], action = '保存', description?: string) =>
    open({ title, fields, action, description, tone: 'form' }),
  async input(title: string, initial = '', options: Partial<Omit<DialogField,'initial'|'key'>> & { action?: string } = {}) {
    const result = await open({ title, tone: 'form', action: options.action ?? (title.startsWith('新建') ? '创建' : '确定'),
      fields: [{ key: 'value', label: '名称', initial, ...options }] });
    return result?.value ?? null;
  },
  async decide(description: string, title = '确认操作', action = '确定', danger = false) {
    return !!(await open({ title, description, action, tone: danger ? 'danger' : 'confirm' }));
  },
  remove: (description: string) => dialogs.decide(description, '确认删除', '删除', true),
  notice: (description: string, title = '操作提示') => open({ title, description, action: '知道了', tone: 'notice' }),
  server: (initial: string) => dialogs.input('切换服务', initial, {
    label: '服务地址', action: '连接', optional: true, placeholder: 'http://127.0.0.1:8080',
    hint: '留空恢复默认服务。切换后需要重新登录。',
    validate: value => {
      if (!value) return;
      try {
        const url = new URL(value);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return;
      } catch { /* Show feedback in the form. */ }
      return '请输入有效的 HTTP 或 HTTPS 服务地址';
    },
  }),
};

export function uniqueName(names: string[]) {
  return (value: string) => names.some(n => n.trim() === value) ? '名称已存在，请换一个名称' : undefined;
}
