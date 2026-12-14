import { RunConfig, splitArgs } from "./model";

/** Split IDEA's [+toolchain] run command into Cargo flags and program arguments. */
export function cargoRunCommand(c: RunConfig): {
  toolchain?: string;
  cargoArgs: string[];
  programArgs: string[];
} {
  const tokens = c.command ? splitArgs(c.command) : [
    "run",
    ...(c.package ? ["--package", c.package] : []),
    ...(c.bin ? ["--bin", c.bin] : []),
  ];
  const toolchain = tokens[0]?.startsWith("+") ? tokens.shift()!.slice(1) : undefined;
  if (toolchain === "" || tokens[0] !== "run") {
    throw new Error("Rust 启动配置需要 cargo run 命令（支持 +toolchain 前缀）");
  }
  const separator = tokens.indexOf("--");
  return {
    toolchain,
    cargoArgs: separator < 0 ? tokens : tokens.slice(0, separator),
    programArgs: [...(separator < 0 ? [] : tokens.slice(separator + 1)), ...splitArgs(c.args)],
  };
}
