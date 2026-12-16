/** 插件宿主错误：带建议 HTTP 状态码（400 校验/操作失败，403 权限，404 不存在）。 */
export class PluginError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = "PluginError";
  }
}
