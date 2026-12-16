# 内置 Node.js 运行时（Android arm64）

本目录为 CHERWIN_FRPC v1.4.0 的 Node 版 WebUI / MCP 服务提供运行时，来自 Termux 官方仓库的
`nodejs-lts` 及其运行依赖（Android bionic / aarch64），未修改二进制内容。

| 文件 | 来源包 | 版本 |
|---|---|---|
| `bin/node` | `nodejs-lts` (aarch64) | 24.24.0-1 |
| `lib/libicudata.so.79` / `libicui18n.so.79` / `libicuuc.so.79` | `libicu` | 79.1 |
| `lib/libcrypto.so.4` / `libssl.so.4` | `openssl3` | 3.6.5 |
| `lib/libsqlite3.so` | `libsqlite` | 3.55.0 |
| `lib/libcares.so` | `c-ares` | 1.34.9 |
| `lib/libc++_shared.so` | `libc++` | 30 |
| `lib/libz.so.1` | `zlib` | 1.4 |

来源仓库：`https://packages.termux.dev/apt/termux-main/`（aarch64）。
可执行方式（脚本中已设置）：`LD_LIBRARY_PATH=$MODDIR/node/lib $MODDIR/node/bin/node ...`（所需共享库均以 NEEDED/SONAME 精确文件名直接存放，无符号链接，便于模块 ZIP 安装）

许可：Node.js 为 MIT；ICU 为 Unicode License；OpenSSL 为 Apache-2.0；其余依赖遵循各自上游许可
（sqlite3 为 Public Domain，c-ares 为 MIT，libc++ 为 Apache-2.0 with LLVM Exception，zlib 为 zlib License）。
