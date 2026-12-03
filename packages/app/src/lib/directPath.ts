/** A readable directory level for the Android direct-path picker. */
export type DirectoryListing = {
  readonly path: string;
  readonly parent: string | null;
  readonly directories: ReadonlyArray<{ readonly name: string; readonly path: string }>;
};
