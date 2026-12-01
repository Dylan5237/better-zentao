export const supportedNode = /^24\.(?:1[1-9]|[2-9]\d|[1-9]\d{2,})\.\d+$/u;
export const setupFailureHelp =
  "如仍无法完成，请把这段输出发给 better-zentao 维护者或公司 IT";

export const nodeUnsupported = {
  ok: false,
  code: "NODE_UNSUPPORTED",
  message:
    "需要 Node 24.x（至少 24.11.0）。请按公司 IT 指引安装，可在 nodejs.org 的 Previous Releases 获取 24.x 安装包。请勿安装 Node 26。",
} as const;
