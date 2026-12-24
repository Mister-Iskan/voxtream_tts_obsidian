declare module "electron" {
  export const remote: { app?: { getPreferredSystemLanguages?(): string[] } } | undefined;
  export const shell: { openPath(path: string): Promise<string> };
}
