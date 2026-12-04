// Insights boards on disk (<STATE_DIR>/insights-boards.json, apart from traces.db so pruning traces never loses a
// board): list, show, save and remove. The Overview is built in; saving it keeps the user's copy, removing that
// copy puts the built-in one back.

import { HubError } from './conversations.ts'
import { BoardError, BUILT_IN_BOARDS, MAX_BOARDS, parseBoard, type Board } from '../domain/insights-boards.ts'

const builtIn = (id: string) => BUILT_IN_BOARDS.some((b) => b.id === id)

interface Doc<T> {
  read(): T | null
  write(v: T): void
}

interface Deps {
  doc: Doc<{ boards: Board[] }>
  now?: () => number
}

export class InsightsBoards {
  private d: Deps
  constructor(d: Deps) {
    this.d = d
  }

  private stored(): Board[] {
    const boards = this.d.doc.read()?.boards
    return Array.isArray(boards) ? boards : []
  }

  /** The built-in boards first, Overview leading (the user's copy if they changed one), then the others as they were made. */
  list(): Board[] {
    const all = this.stored()
    return [...BUILT_IN_BOARDS.map((b) => all.find((x) => x.id === b.id) ?? b), ...all.filter((b) => !builtIn(b.id))]
  }

  get(id: string): Board {
    const b = this.list().find((x) => x.id === id)
    if (!b) throw new HubError(404, `No board "${id}"`)
    return b
  }

  put(id: string, body: unknown): Board {
    let board: Board
    try {
      board = parseBoard(body, id)
    } catch (e) {
      if (e instanceof BoardError) throw new HubError(400, e.message)
      throw e
    }
    const all = this.stored()
    const at = all.findIndex((b) => b.id === id)
    if (at < 0 && all.filter((b) => !builtIn(b.id)).length >= MAX_BOARDS && !builtIn(id)) {
      throw new HubError(400, `There are already ${MAX_BOARDS} boards; remove one first`)
    }
    // Who made it and what was asked stay when a change doesn't say (a hand edit keeps "You asked: …").
    const was = all[at] ?? null
    const kept = { ...(was?.createdBy ? { createdBy: was.createdBy } : {}), ...(was?.asked ? { asked: was.asked } : {}) }
    const saved = { ...kept, ...board, updated: (this.d.now ?? Date.now)() }
    if (at < 0) all.push(saved)
    else all[at] = saved
    this.d.doc.write({ boards: all })
    return saved
  }

  /** Removing the Overview drops the user's copy; the built-in one stays. */
  remove(id: string): void {
    const all = this.stored()
    const rest = all.filter((b) => b.id !== id)
    if (rest.length === all.length) {
      if (builtIn(id)) return
      throw new HubError(404, `No board "${id}"`)
    }
    this.d.doc.write({ boards: rest })
  }
}
