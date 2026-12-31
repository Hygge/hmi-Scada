import type { AlarmGroupMeta } from '../../types/scada';

export function alarmTree(groups: AlarmGroupMeta[]) {
  const children = new Map<string, AlarmGroupMeta[]>();
  for (const group of groups) {
    const parent = group.parentId || '';
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(group);
  }
  const rows: { group: AlarmGroupMeta; level: number; path: string }[] = [];
  const members = new Map<string, Set<string>>();
  const visit = (parent: string, level: number, path: string) => {
    for (const group of children.get(parent) ?? []) {
      if (members.has(group.id) || level >= 16) continue;
      const tags = new Set(group.tagIds);
      members.set(group.id, tags);
      rows.push({ group, level, path: path + group.name });
      visit(group.id, level + 1, path + group.name + ' / ');
      for (const id of tags) members.get(parent)?.add(id);
    }
  };
  visit('', 0, '');
  return { rows, members };
}
