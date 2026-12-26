// What Bun adds to Node's types and src/ uses. Declared here so that the type check needs no @types/bun.
interface ImportMeta {
  /** The directory of the current file. */
  readonly dir: string
  /** The path of the current file. */
  readonly path: string
}

declare namespace Bun {
  /** The cells a text takes on a terminal. */
  function stringWidth(text: string): number
  /** The script bun was started with. */
  const main: string
  function which(command: string): string | null
  function sleep(ms: number): Promise<void>
  function spawn(argv: string[], options?: object): {
    readonly pid: number
    readonly exitCode: number | null
    readonly exited: Promise<number>
  }
}
