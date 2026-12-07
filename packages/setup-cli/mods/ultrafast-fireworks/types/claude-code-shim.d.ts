// The `claude-code` plugin SDK ships with the Claude Code runtime, not with this
// repository, so a clean checkout has no types for it. Claude Code writes the
// real types to .claude-plugin/types/ when it loads the mod, and that directory
// is gitignored. This file stands in for the SDK during `npm run typecheck`
// only: it declares the handful of members the mod uses as `any`. Nothing
// loads it at runtime, and it is not part of the mod's shipped files.
declare module "claude-code" {
  export const atom: (...args: any[]) => any;
  export function read(engine: any, ref: any): Promise<any>;
  export function update(engine: any, ref: any, next: (current: any) => any): Promise<void>;
  export type EngineInterface = any;
  export type Register = any;
  export type Timer = any;
}