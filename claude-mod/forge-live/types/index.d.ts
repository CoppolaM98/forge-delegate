export type Step = { kind: 'think' | 'tool' | 'say' | 'error' | 'note'; text: string }

export type Run = {
  /** The tool_use_id of the forge-delegate call. */
  id: string
  /** Log file under ~/.forge-delegate/runs, once matched. */
  log?: string
  started: number
  /** The delegated task's first 300 characters, matched against the log's forge_meta line. */
  task: string
  pos: number
  steps: Step[]
  /** The thought being written right now (from reasoning deltas). */
  thought: string
  isDone: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'forge-live': { runs: Shaped<Run[]>; isOpen: boolean; isDismissed: boolean }
  }
}
