import type { Screen } from '../types/scada';
import { dialogs } from '../components/common/dialogs';

type Backup = { screen: Screen; key: string; at: number; raw: string };
type Owner = { key: string; recovered?: { key: string; raw: string }; last?: Screen };
const active = new Map<string, Owner>();
const prefix = (scope: string, id: string) => 'scada.draft.v1.' + scope + '.' + id;
let serial = 0;
const newKey = (base: string) =>
  base + '#' + Date.now().toString(36) + '-' + ++serial + '-' + Math.random().toString(36).slice(2);

// Enumerate only once per project load. Legacy single-window keys remain readable.
export function draftIndex(scope: string) {
  active.clear();
  const keys = new Map<string, string[]>();
  const root = prefix(scope, '');
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(root)) continue;
      const id = key.slice(root.length).split('#')[0];
      const list = keys.get(id) ?? [];
      list.push(key);
      keys.set(id, list);
    }
  } catch {
    /* Writes report quota or storage failures in the workbench. */
  }
  return keys;
}

function readBackup(key: string, original: Screen): Backup | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    const draft = (data?.screen ?? data) as Screen;
    if (
      draft.id === original.id &&
      draft.projectId === original.projectId &&
      typeof draft.name === 'string' &&
      typeof draft.folder === 'string' &&
      typeof draft.updatedAt === 'string' &&
      !!draft.updatedAt &&
      typeof draft.background === 'string' &&
      draft.schemaVersion === original.schemaVersion &&
      Number.isInteger(draft.width) &&
      draft.width > 0 &&
      Number.isInteger(draft.height) &&
      draft.height > 0 &&
      Array.isArray(draft.content?.nodes) &&
      new Set(draft.content.nodes.map((n) => n?.id)).size === draft.content.nodes.length &&
      draft.content.nodes.every(
        (n) =>
          typeof n?.id === 'string' &&
          n.id &&
          typeof n.name === 'string' &&
          typeof n.type === 'string' &&
          typeof n.props === 'object' &&
          n.props &&
          !Array.isArray(n.props) &&
          [n.x, n.y, n.width, n.height].every(Number.isFinite) &&
          n.width >= 0 &&
          n.height >= 0 &&
          (!n.events || Array.isArray(n.events))
      )
    )
      return { screen: draft, key, raw, at: Number.isFinite(data.at) ? data.at : 0 };
  } catch {
    /* Ignore invalid backups without modifying the server version. */
  }
  return null;
}
const label = (b: Backup, screen: Screen) =>
  (b.at ? new Date(b.at).toLocaleString() : '旧版备份') +
  ' · ' +
  b.screen.name +
  ' · ' +
  b.screen.content.nodes.length +
  ' 个图元' +
  (b.screen.updatedAt !== screen.updatedAt ? ' · 服务器版本已变化' : '');

export async function chooseDraft(original: Screen, keys: string[]) {
  const drafts = keys
    .map((key) => readBackup(key, original))
    .filter((b): b is Backup => !!b)
    .sort((a, b) => b.at - a.at);
  if (!drafts.length) return;
  const detail = '恢复后仍会检查服务器版本。取消会保留备份。';
  if (drafts.length === 1) {
    const restore = await dialogs.decide(
      '恢复「' + original.name + '」的本机草稿？' + label(drafts[0], original) + '。' + detail,
      '发现未保存的画面',
      '恢复草稿'
    );
    return restore ? drafts[0] : undefined;
  }
  const choice = await dialogs.form(
    '选择「' + original.name + '」的本机草稿',
    [
      {
        key: 'version',
        label: '备份时间与内容',
        initial: '0',
        options: drafts.map((b, i) => ({ value: String(i), label: i + 1 + '. ' + label(b, original) })),
      },
    ],
    '恢复选中草稿',
    '只恢复选中的版本，其他窗口的草稿继续保留。' + detail
  );
  if (choice) return drafts[Number(choice.version)];
}

export function recoverBackup(scope: string, backup: Backup) {
  const base = prefix(scope, backup.screen.id);
  active.set(base, {
    key: newKey(base),
    recovered: { key: backup.key, raw: backup.raw },
    last: backup.screen,
  });
}

function consumeRecovered(owner: Owner) {
  const old = owner.recovered;
  if (!old) return;
  // A recovered snapshot may still be open in another tab. Never remove a more recent write.
  if (localStorage.getItem(old.key) === old.raw) localStorage.removeItem(old.key);
  owner.recovered = undefined;
}

export function storeDraft(scope: string, screen: Screen) {
  const base = prefix(scope, screen.id);
  let owner = active.get(base);
  if (!owner) {
    owner = { key: newKey(base) };
    active.set(base, owner);
  }
  if (owner.last === screen) return;
  localStorage.setItem(owner.key, JSON.stringify({ screen, at: Date.now() }));
  consumeRecovered(owner);
  owner.last = screen;
}
export function discardDraft(scope: string, id: string) {
  const base = prefix(scope, id);
  const owner = active.get(base);
  if (!owner) return;
  localStorage.removeItem(owner.key);
  consumeRecovered(owner);
  active.delete(base);
}

// Another window recovered the same snapshot. Recreate our own backup if it is still dirty.
export function invalidateDraft(key: string | null) {
  let changed = false;
  for (const owner of active.values()) {
    if (key === null || owner.key === key || owner.recovered?.key === key) {
      owner.last = undefined;
      changed = true;
    }
  }
  return changed;
}
