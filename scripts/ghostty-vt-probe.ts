import { dlopen, FFIType, ptr, toArrayBuffer, type Pointer } from "bun:ffi";

import { KIWI_VT_ABI } from "@kiwi/core/node/own-tools.ts";

const at = (cell: BigUint64Array): Pointer => Number(cell[0]) as Pointer;

export type Probe = { version: string; abi: number; screen: string };

export function probe(lib: string): Probe {
  const { symbols: g, close } = dlopen(lib, {
    ghostty_version: { args: [], returns: FFIType.cstring },
    kiwi_vt_abi: { args: [], returns: FFIType.u32 },
    ghostty_terminal_new: { args: [FFIType.ptr, FFIType.ptr, FFIType.u16, FFIType.u16], returns: FFIType.i32 },
    ghostty_terminal_vt_write: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
    ghostty_terminal_free: { args: [FFIType.ptr], returns: FFIType.void },
    ghostty_formatter_terminal_new: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ghostty_formatter_format_alloc: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    ghostty_formatter_free: { args: [FFIType.ptr], returns: FFIType.void },
    ghostty_free: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void },
  });
  try {
    const term = new BigUint64Array(1);
    if (g.ghostty_terminal_new(null, ptr(term), 80, 24) !== 0) throw new Error("ghostty_terminal_new failed");
    const t = at(term);
    const fmt = new BigUint64Array(1);
    try {
      const text = Buffer.from("Hello, \x1b[1;32mworld\x1b[0m!\r\n");
      g.ghostty_terminal_vt_write(t, ptr(text), text.length);
      if (g.ghostty_formatter_terminal_new(null, ptr(fmt), t) !== 0) throw new Error("ghostty_formatter_terminal_new failed");
      const buf = new BigUint64Array(1);
      const len = new BigUint64Array(1);
      if (g.ghostty_formatter_format_alloc(at(fmt), null, ptr(buf), ptr(len)) !== 0) throw new Error("ghostty_formatter_format_alloc failed");
      const screen = Buffer.from(toArrayBuffer(at(buf), 0, Number(len[0]))).toString("utf8");
      g.ghostty_free(null, at(buf), Number(len[0]));
      return { version: String(g.ghostty_version()), abi: g.kiwi_vt_abi(), screen };
    } finally {
      if (fmt[0]) g.ghostty_formatter_free(at(fmt));
      g.ghostty_terminal_free(t);
    }
  } finally {
    close();
  }
}

if (import.meta.main) {
  const lib = process.argv[2];
  if (!lib) {
    console.error("usage: bun scripts/ghostty-vt-probe.ts LIB [VERSION]: loads libkiwi-vt, writes Hello, world! to a terminal in it and reads the screen back");
    process.exit(2);
  }
  const { version, abi, screen } = probe(lib);
  const want = process.argv[3];
  if (want && version !== want) {
    console.error(`${lib} says it is libghostty-vt ${version}, not ${want}`);
    process.exit(1);
  }
  if (abi !== KIWI_VT_ABI) {
    console.error(`${lib}'s src/vt/shim.c says ABI ${abi}, not ${KIWI_VT_ABI}`);
    process.exit(1);
  }
  if (!screen.includes("Hello, world!")) {
    console.error(`a terminal in ${lib} fed "Hello, world!" shows ${JSON.stringify(screen)}`);
    process.exit(1);
  }
  console.log(`${lib}: libghostty-vt ${version} with kiwi-vt ABI ${abi}, and a terminal in it shows Hello, world!`);
}
