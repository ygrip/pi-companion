import type { BackgroundWorkItem, Session, SessionTask } from '../types.ts';

export function backgroundItems(work: Session['backgroundWork']) {
  return [
    ...(work?.shells ?? []).map(item => ({ ...item, kind: 'Shell' as const, icon: 'activity' as const })),
    ...(work?.agents ?? []).map(item => ({ ...item, kind: 'Subagent' as const, icon: 'brain' as const }))
  ];
}
export type WorkItem = ReturnType<typeof backgroundItems>[number];

export function isActive(item: BackgroundWorkItem) {
  return item.state === undefined || ['running', 'working', 'queued'].includes(item.state);
}

export function workState(item: WorkItem) {
  if (item.state !== undefined) return item.state;
  if (item.kind === 'Shell') return 'running';
  return 'working';
}

export function outputPreview(output?: string) {
  return output?.split(/\r?\n/).find(line => line.trim() && !/^(stdout|stderr):\s*$/i.test(line.trim()))?.trim();
}

export function leafTasks(tasks: SessionTask[]) {
  const parents = new Set(tasks.map(task => task.parentId));
  return tasks.filter(task => !parents.has(task.id));
}

export const taskLabels = { pending: 'Pending', in_progress: 'In progress', completed: 'Done' } as const;
export const taskIcons = { pending: 'clock', in_progress: 'activity', completed: 'check' } as const;
