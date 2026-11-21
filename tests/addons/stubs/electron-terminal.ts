export * from "../../stubs/electron";

export const BrowserWindow = {
  getAllWindows: () => [],
};

export const shell = {
  openExternal: async (_url: string) => undefined,
};
