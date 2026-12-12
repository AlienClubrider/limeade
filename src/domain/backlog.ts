// backlog.tsv, the Assistant's jobs: "id state session title note updated" per line, as `fleet task` keeps it.
// Pure: the control plane's tasks and task_set tools read and write it through these.

export interface Task {
  id: string
  state: string
  session: string
  title: string
  note: string
  updated: string
}

const clean = (v: string) => v.replace(/[\t\n]/g, ' ').trim()

export function parseBacklog(text: string): Task[] {
  return text.split('\n').filter(Boolean).map((l) => {
    const [id = '', state = '', session = '-', title = '', note = '-', updated = ''] = l.split('\t')
    return { id, state, session, title, note, updated }
  })
}

export function backlogText(tasks: readonly Task[]): string {
  return tasks.map((t) => [t.id, t.state, t.session, t.title, t.note, t.updated].join('\t')).join('\n') + (tasks.length ? '\n' : '')
}

/** "#12 running Dark theme | session: dark-theme | note | 2026-12-12T…", as `fleet task list` prints it. */
export function taskLine(t: Task): string {
  return `#${t.id} ${t.state.padEnd(7)} ${t.title} | session: ${t.session} | ${t.note} | ${t.updated}`
}

export interface TaskChange {
  title?: string
  state?: string
  worker?: string
  note?: string
}

/** Adds a task (next id) and returns the backlog and its id. */
export function addTask(tasks: readonly Task[], c: TaskChange, now: string): { tasks: Task[]; id: string } {
  if (!c.title?.trim()) throw new Error('a new task needs a title')
  const id = String(Math.max(0, ...tasks.map((t) => Number(t.id) || 0)) + 1)
  const t: Task = { id, state: clean(c.state || 'queued'), session: clean(c.worker || '-'), title: clean(c.title), note: clean(c.note || '-'), updated: now }
  return { tasks: [...tasks, t], id }
}

/** Changes one task; only the 20 newest done tasks are kept (as `fleet task set`). */
export function setTask(tasks: readonly Task[], id: string, c: TaskChange, now: string): Task[] {
  if (!tasks.some((t) => t.id === id)) throw new Error(`no task #${id}`)
  const next = tasks.map((t) => (t.id !== id ? t : {
    ...t,
    ...(c.title !== undefined ? { title: clean(c.title) } : {}),
    ...(c.state !== undefined ? { state: clean(c.state) } : {}),
    ...(c.worker !== undefined ? { session: clean(c.worker) || '-' } : {}),
    ...(c.note !== undefined ? { note: clean(c.note) || '-' } : {}),
    updated: now,
  }))
  const done = next.filter((t) => t.state === 'done').sort((a, b) => a.updated.localeCompare(b.updated)).slice(-20)
  return [...next.filter((t) => t.state !== 'done'), ...done].sort((a, b) => Number(a.id) - Number(b.id))
}
