// What Bun adds to Node's types and src/ uses. Declared here so that the type check needs no @types/bun.
interface ImportMeta {
  /** The directory of the current file. */
  readonly dir: string
}
